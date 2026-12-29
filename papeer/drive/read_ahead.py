"""Drive requests of one pass side by side: the counterpart of frontend/src/runtime/edits/readAhead.ts.

One file costs four or five requests, one after another, and nearly all of that time is waiting for the network.
The files do not depend on each other, so a few of them are under way at once.
"""
from collections import deque
from concurrent.futures import ThreadPoolExecutor

AT_ONCE = 6


def consume_in_order(items, load, consume):
    """`load(item)` on helper threads, AT_ONCE at a time; `consume(item, result)` on this thread, strictly in the
    order of `items`. `items` is also read on this thread, a few items ahead, so it may look at the clock or at a
    cancellation before it gives the next one.

    A failed load is raised here when its turn comes, one of `items` or `consume` at once. Nothing starts after it,
    and what is under way has ended by then, unconsumed: the caller may close what the helpers used.
    """
    items = iter(items); under_way = deque()
    with ThreadPoolExecutor(AT_ONCE, thread_name_prefix='drive-file') as helpers:
        try:
            while True:
                while len(under_way) < AT_ONCE:
                    try: item = next(items)
                    except StopIteration: break
                    under_way.append((item, helpers.submit(load, item)))
                if not under_way: return
                item, result = under_way.popleft()
                consume(item, result.result())
        finally:
            for _item, result in under_way: result.cancel()
