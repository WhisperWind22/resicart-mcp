"""Local reorder suggestions: no live price assumptions and no merchant writes."""
from decimal import Decimal
import json
from .core import AccountError, identifier


def suggest(service, order_id):
    identifier(order_id)
    with service.db() as db:
        rows = db.execute('''SELECT payload FROM history WHERE store=? AND account=?
            AND generation=? AND order_id=? ORDER BY line_id LIMIT 1001''',
            (service.store,service.account,service.history_generation,order_id)).fetchall()
    if len(rows)>1000:raise AccountError('HISTORY_SIZE_LIMIT')
    grouped,excluded={},0
    for row in rows:
        line=json.loads(row['payload'])
        if line['status']!='received' or line['quantity'] is None:
            excluded+=1;continue
        qty=Decimal(line['quantity'])
        # Current cart writes support exact unit counts, not weighed products.
        if qty!=qty.to_integral_value():excluded+=1;continue
        pid=line['product_id'];grouped[pid]=grouped.get(pid,0)+int(qty)
    if len(grouped)>20 or any(not 1<=v<=1000 for v in grouped.values()):
        raise AccountError('CART_PLAN_SIZE_LIMIT')
    return {'items':[{'product_id':p,'quantity':q} for p,q in sorted(grouped.items())],
            'excluded_lines':excluded,'complete':False,'requires_fresh_prices':True,
            'mutates_merchant_cart':False,'submitted':False,
            'note':'Received lines only, partial local history. Review variant and absolute quantities, then plan a cart. Not a live availability promise.'}
