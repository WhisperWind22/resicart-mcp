"""Cross-check browser candidates without injecting public offers into Chrome."""
from __future__ import annotations

from .vkusvill_composition import composition_issue
from .vkusvill_match import match_issue


class InvalidSnapshot(ValueError):
    """Browser response does not describe the requested ordered candidates."""


def check_candidates(data, arguments, index, cache):
    """Require complete URL coverage, including alternatives used by upgrades and splits."""
    try:
        order = data['orders'][index]
        if order['store'] != 'vkusvill':
            raise InvalidSnapshot
        requested = ((group, line) for group in arguments['groups'] for line in group['lines'])
        checks = []
        for (group, original), line in zip(requested, order['lines'], strict=True):
            rules = [scope['rules'] for scope in (arguments, group, original) if scope.get('rules')]
            if original['need'] != line['need']:
                raise InvalidSnapshot
            urls = original['urls_by_store'][index]
            for url, candidate in zip(urls, line['candidates'], strict=True):
                if candidate['url'] != url:
                    raise InvalidSnapshot
                public = cache.get(url)
                issue = 'public_search_missing' if public is None else match_issue(
                    public, candidate, whole_packs=original['need']['unit'] == 'pcs')
                if issue is None:
                    issue = composition_issue(public, rules)
                check = {'url': url, 'issue': issue}
                if candidate.get('issue') or candidate.get('status') != 'eligible':
                    check['browser'] = {key: candidate[key] for key in ('status', 'issue', 'checks') if key in candidate}
                if issue == 'conditional_price' and public.get('price'):
                    check['public_price'] = public['price']
                checks.append(check)
        if not any(check['issue'] for check in checks):
            _validate_selections(order, data.get('split'))
        return checks
    except (KeyError, IndexError, TypeError, ValueError) as exc:
        raise InvalidSnapshot from exc


def _validate_selections(order, split):
    lines = order['lines']
    for line in lines:
        offers = {item['url']: item for item in line['candidates']}
        for choice in (line['cheapest'], line['preferred']):
            if choice is not None:
                item = offers[choice['url']]
                if choice['goods_minor'] != choice['quantity'] * item['price_minor']:
                    raise InvalidSnapshot

    def preview(proposal, positions, upgrades=()):
        if 'preview' not in proposal:
            return
        for position, row in zip(positions, proposal['preview'], strict=True):
            if not 1 <= position <= len(lines) or row['position'] != position:
                raise InvalidSnapshot
            line = lines[position - 1]
            choice = line['preferred' if position in upgrades else 'cheapest']
            if choice is None:
                if 'url' in row or 'issue' not in row:
                    raise InvalidSnapshot
            elif any(row[key] != value for key, value in choice.items()):
                raise InvalidSnapshot

    positions = range(1, len(lines) + 1)
    preview(order, positions)
    if preference := order.get('preference'):
        preview(preference, positions, preference.get('positions', ()))
    if split:
        for part in split['orders']:
            if part['store'] == 'vkusvill':
                preview(part, part['positions'])


def without_rejected(arguments, index, rejected):
    def filtered(line):
        stores = line['urls_by_store'].copy()
        stores[index] = [url for url in stores[index] if url not in rejected]
        return {**line, 'urls_by_store': stores}

    return {**arguments, 'groups': [dict(group, lines=[filtered(line) for line in group['lines']])
                                    for group in arguments['groups']]}


def brief_orders(data):
    # Mirror the extension's brief result; full evidence is only needed inside this process.
    for order in data['orders']:
        for line in order['lines']:
            line['excluded'] = [{k: c[k] for k in ('url', 'status', 'issue', 'checks') if k in c}
                                for c in line.pop('candidates') if c.get('issue') or c['status'] != 'eligible']
