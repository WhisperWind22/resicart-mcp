"""Keep a WB catalog request on its already approved server destination."""

import re
from urllib.parse import quote, unquote_plus, urlsplit, urlunsplit

from .browser_capture import wb_url
from .server_refresh import ServerRefreshError

DESTINATION = re.compile(r"-?[0-9]{1,12}(?:,-?[0-9]{1,12}){0,4}")


def request_destination(job, request, saved_dest):
    url = request.get("url")
    if (saved_dest is None or job.get("store") != "wildberries"
            or job.get("scope") != "catalog" or request.get("method") != "GET"
            or not wb_url(url)):
        return url
    if not isinstance(saved_dest, str) or not DESTINATION.fullmatch(saved_dest):
        raise ServerRefreshError("WB_DESTINATION_CHANGED")
    parsed = urlsplit(url)
    parts = parsed.query.split("&")
    destinations = [i for i, part in enumerate(parts)
                    if unquote_plus(part.partition("=")[0]) == "dest"]
    if len(destinations) != 1:
        raise ServerRefreshError("WB_DESTINATION_CHANGED")
    index = destinations[0]
    name, separator, value = parts[index].partition("=")
    if not separator or not DESTINATION.fullmatch(unquote_plus(value)):
        raise ServerRefreshError("WB_DESTINATION_CHANGED")
    if unquote_plus(value) == saved_dest:
        return url
    # Preserve every other query component byte-for-byte, including order.
    parts[index] = name + "=" + quote(saved_dest, safe=",")
    return urlunsplit(parsed._replace(query="&".join(parts)))
