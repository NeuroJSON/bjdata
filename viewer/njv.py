#!/usr/bin/env python3
r"""njv.py - print the outline of a BJData (Draft 4), UBJSON or JSON file; a Python port of njv

Usage: njv.py file.bjd [--max-data 100] [--max-str 200] [--debug] [--big-endian]

Prints each top-level value of the file as indented, JSON-like text, keeping only the start of
long data, so that the layout of even a large file can be seen at a glance. Every value is read
as the specification says, so the outline is exact, and a file that breaks the specification is
reported where it does, not guessed at.

Options
  --max-data N        a container of more than N items shows its first 4 (default 100)
  --max-str N         a string of more than N characters keeps its first and last N/2 (default 200)
  --debug             also print the byte offset and marker of each value as it is read
  --big-endian, --be  read UBJSON (or BJData Draft 1): big-endian numbers, and typed
                      containers of any type

Input
  BJData Draft 4 (https://github.com/NeuroJSON/bjdata): little-endian numbers, one or more
  top-level values, no-op (N) markers skipped wherever the specification allows them.
  JSON, if the file starts with [ or { and parses as one or more JSON values (NDJSON too):
  shown the same way, with the keys in their original order.

Output
  null, true, false, 3.5       as in JSON; float32 (d) with 7 significant digits; NaN, Inf, -Inf
  "text"                       strings (S) and chars (C), UTF-8 if valid, else Latin-1, with
                               \" \\ \n \t \r escaped and other control characters as \uXXXX
  3.14159265358979323846       high-precision numbers (H), unquoted
  [1, 2, 3]                    a list: on one line if short and flat, else an item a line
  {"key": value}               an object, written with one member a line
  ... (N more)                 the items past the first 4 of a list, object or SoA longer
                               than --max-data
  <N values: [0,1,2,3]...>     a typed 1-D array longer than --max-data
  <[2 3 4] col: [...]>         a typed N-D array (#[dims] or #[[dims]]): its dims, row- or
                               column-major (row, col), and its values in stored order
  <SOA row dims=[3]> [...]     a structure of arrays ([${schema}#n row-major, {${schema}#n
                               column-major), shown as records; fixed strings, dictionaries
                               ([$S#n ...) and offset tables ([$U]) decoded
  <epoch_s: 1705314600>        a reserved extension type (E), decoded: epoch_s, epoch_us,
                               epoch_ns, date, time_s, datetime_us, timedelta_us, complex64,
                               complex128, uuid
  <ext:99:616263>              any other extension type: its id and payload in hex

Errors
  Reading stops at the first byte that breaks the specification, printing "Error at <offset>:
  <reason>" and a hex dump of the bytes around it, with exit code 1. Errors include counts or
  lengths past the end of the data, unknown or invalid markers, typed containers without a
  count, no-ops where none is allowed, SoA records of 0 bytes and invalid offset tables.

Examples
  njv.py data.bjd                             the outline, up to 100 items a container
  njv.py data.bjd --max-data 10 --max-str 40  a shorter outline
  njv.py data.ubj --be                        a UBJSON file
  njv.py data.json                            a JSON file, shown the same way

The Perl njv, njv.py (Python 3) and njv.js (Node.js, or a web page) are the same program and
print the same text.

Author:  Qianqian Fang <q.fang at neu.edu>
License: BSD-3-clause
"""
import sys, re, argparse
from struct import Struct, calcsize, unpack

ap = argparse.ArgumentParser(prog='njv.py', description=__doc__.split('\n')[0].split(' - ')[1])
ap.add_argument('file')
ap.add_argument('--max-data', type=int, default=100, help='values shown of a container (100)')
ap.add_argument('--max-str', type=int, default=200, help='characters shown of a string (200)')
ap.add_argument('--debug', action='store_true', help='print the offset of each marker')
ap.add_argument('--big-endian', '--be', dest='big', action='store_true', help='UBJSON (and BJData Draft 1)')
A = ap.parse_args()
buf = open(A.file, 'rb').read()
sys.stdout.reconfigure(encoding='utf-8')
sys.setrecursionlimit(20000)
print('# File: %s (%d bytes)\n' % (A.file, len(buf)))

# struct formats of the fixed-size types; --big-endian reads UBJSON (and BJData Draft 1)
M = dict(i='b', U='B', I='h', u='H', l='i', m='I', L='q', M='Q', h='e', d='f', D='d', C='B', B='B')
ST = {t: Struct(('>' if A.big else '<') + f) for t, f in M.items()}
SZ = {t: s.size for t, s in ST.items()}
INT = set('iUIulmLM')

def g(x, p=15, plus=''):    # C's %.<p>g, with Perl's names of the non-finite numbers
    s = 'NaN' if x != x else ('-Inf' if x < 0 else 'Inf') if x in (float('inf'), float('-inf')) else '%.*g' % (p, x)
    return ('+' if plus and s[0] != '-' else '') + s

def nv(x): return '0' if x == 0 else g(x)    # a float as Perl prints it

# reserved extension types: name, struct format of the payload, display function
EXT = {1: ('epoch_s', '<I', str), 2: ('epoch_us', '<q', str), 3: ('epoch_ns', '<qI', lambda s, n: '%d.%09d' % (s, n)),
       4: ('date', '<hBB', lambda *v: '%d-%02d-%02d' % v), 5: ('time_s', '<BBBx', lambda *v: '%02d:%02d:%02d' % v),
       6: ('datetime_us', '<q', str), 7: ('timedelta_us', '<q', str),
       8: ('complex64', '<ff', lambda a, b: g(a, 7) + g(b, 7, '+') + 'i'),
       9: ('complex128', '<dd', lambda a, b: g(a, 15) + g(b, 15, '+') + 'i'),
       10: ('uuid', '16s', lambda r: '-'.join(r.hex()[a:b] for a, b in ((0, 8), (8, 12), (12, 16), (16, 20), (20, 32))))}

PRE = min(A.max_data, 4)    # values shown of a container longer than --max-data
pos = depth = 0
row, rec, cnt, payload, OFF = False, 0, 0, b'', []    # the SoA being read

class Err(Exception): pass
def die(msg): raise Err(msg)

# reading bytes
def fits(n):
    if n > len(buf) - pos: die('a count larger than the data')
def take(n):
    global pos
    fits(n); pos += n
    return buf[pos - n:pos]
def take1(): return chr(take(1)[0])
def peek(): return chr(buf[pos]) if pos < len(buf) else ''
def eat(c):    # consume c if it is next
    global pos
    if peek() != c: return False
    pos += 1
    return True
def skipN():    # skip no-ops, return the next byte
    global pos
    while pos < len(buf) and buf[pos] == 78: pos += 1
    return peek()
def mk(c): return "'%s'" % c if len(c) == 1 and '!' <= c <= '~' else '0x%02x' % (ord(c) if c else 0)
def prod(d):
    n = 1
    for x in d: n *= x
    return n

def raw(t, b=None): return ST[t].unpack(take(SZ[t]) if b is None else b)[0]

def num(t, b=None):    # a value of fixed-size type t, from the bytes b or the input
    v = raw(t, b)
    return nv(v) if t in 'hD' else g(v, 7) if t == 'd' else quote(bytes([v])) if t == 'C' else str(v)

def uint():    # an integer with its marker: a count, length or dimension
    t = take1()
    if t not in INT: die('expected an integer, found ' + mk(t))
    v = raw(t)
    if v < 0: die('negative count %d' % v)
    return v

# text
ESC = {'\n': '\\n', '\t': '\\t', '\r': '\\r'}
def utf8(b):
    try: return b.decode('utf-8')
    except UnicodeDecodeError: return b.decode('latin-1')
def cut(s):
    h = int(A.max_str / 2)
    return s[:h] + '...' + s[-h:] if len(s) > A.max_str else s

def quote(b, m=None):    # bytes as a quoted string (UTF-8 if valid, else Latin-1); H, a big number, unquoted
    s = cut(utf8(b))
    if m == 'H': return s
    s = re.sub(r'(["\\])', r'\\\1', s)
    return '"' + re.sub(r'[\x00-\x1f]', lambda c: ESC.get(c[0], '\\u%04x' % ord(c[0])), s) + '"'
def key(): return quote(take(uint()))
def ind(s): return s.replace('\n', '\n  ')
def more(n, l): return l + ['... (%d more)' % (n - len(l))] if n > len(l) else l    # l of n items
def cap(l): return more(len(l), l[:PRE] if len(l) > A.max_data else l)

def arr(l):    # a list: on one line if short and flat, else an item a line
    s = '[' + ', '.join(l) + ']'
    return s if len(l) <= 10 and len(s) < 80 and '\n' not in s else '[\n' + ',\n'.join('  ' + ind(x) for x in l) + '\n]'

def obj(kv):    # (name, value) pairs: a member a line
    return '{\n' + ',\n'.join('  ' + x for x in cap([k + ': ' + ind(v) for k, v in kv])) + '\n}' if kv else '{}'

# values
def value(m=None):    # one value: its marker is read, or is m in a typed container
    m = m or take1()
    if A.debug: print('# %6d: %s%s' % (pos, '  ' * depth, mk(m)))
    if m in 'ZTF' and m: return {'Z': 'null', 'T': 'true', 'F': 'false'}[m]
    if m in SZ: return num(m)
    if m in ('S', 'H'): return quote(take(uint()), m)
    if m == 'E': return ext()
    if m in ('[', '{'): return container(m)
    die('unknown marker ' + mk(m))

def ext():    # [E][type id][length][payload]
    i = uint()
    r = take(uint())
    name, f, show = EXT.get(i, (None, '', None))
    if name and len(r) == calcsize(f): return '<%s: %s>' % (name, show(*unpack(f, r)))
    return '<ext:%d:%s>' % (i, r.hex())

def items(n, end, f):    # n items, or items up to the byte end; no-ops before each are skipped
    global pos
    v = []
    if n is not None:
        fits(n)
        for _ in range(n):
            skipN()
            v.append(f())
        return v
    while skipN() != end: v.append(f())
    pos += 1
    return v

def count():    # after #: (None, [n]), or N-D dims: ('row', dims) for [dims], ('col', dims) for [[dims]]
    if not eat('['): return None, [uint()]
    col = eat('[')
    d = dims()
    if col and not eat(']'): die('expected ] after the dims')
    return 'col' if col else 'row', d

def dims():    # after [: integers, typed ($) and counted (#), counted, or up to ]
    t = take1() if eat('$') else None
    n = uint() if eat('#') else None
    if t is None: return items(n, ']', uint)
    if n is None or t not in INT: die('invalid dims type ' + mk(t))
    fits(n * SZ[t])
    return [raw(t) for _ in range(n)]

def container(c):    # after [ or {: an array or object, optionally with a type ($) and count (#)
    global depth
    o = c == '{'
    depth += 1
    try:
        t = take1() if eat('$') else None
        if t == '{' and not A.big: return soa(not o)
        if t is not None and t not in SZ and not A.big: die('invalid container type ' + mk(t))
        nd, d = count() if eat('#') else (None, [])
        if t is not None and not d: die('a typed container without a count')
        n = d[0] if d else None
        if o: return obj(items(n, '}', lambda: (key(), value(t))))
        if t is not None: return typed(t, nd, d)
        return arr(cap(items(n, ']', value)))
    finally:
        depth -= 1

def typed(t, nd, d):    # an array of type t and dims d, N-D if nd (row or col)
    global pos
    n = prod(d)
    fits(n * SZ.get(t, 0 if t in ('T', 'F', 'Z') else 1))
    if t not in SZ: return arr(cap([value(t) for _ in range(n)]))    # UBJSON: any type, no markers
    v = [num(t) for _ in range(PRE if n > A.max_data else n)]
    pos += (n - len(v)) * SZ[t]
    if not nd and len(v) == n: return arr(v)
    return '<' + ('[%s] %s' % (' '.join(map(str, d)), nd) if nd else '%d values' % n) + ': [' + ','.join(v) + (']...>' if len(v) < n else ']>')

# structure of arrays: the schema becomes closures giving the text of record i
def soa(r):    # after [${ or {${: row-major for [, column-major for {
    global row, rec, cnt, payload, OFF
    saved = row, rec, cnt, payload, OFF
    row, rec, OFF = r, 0, []
    try:
        f = struct()
        if not rec: die('a SoA record of 0 bytes')
        if not eat('#'): die('a SoA without a count')
        nd, d = count()
        cnt = prod(d)
        payload = take(cnt * rec)
        for t, o, s in OFF:    # offset tables and string buffers follow the records, in schema order
            fits((cnt + 1) * SZ[t])
            o[:] = [raw(t) for _ in range(cnt + 1)]
            if any(o[j] > o[j + 1] for j in range(cnt)): die('a decreasing string offset')
            s[0] = take(o[-1])
        return '<SOA %s dims=[%s]> ' % ('row' if row else 'column', ' '.join(map(str, d))) + \
            arr(more(cnt, [f(i) for i in range(PRE if cnt > A.max_data else cnt)]))
    finally:
        row, rec, cnt, payload, OFF = saved

def leaf(n, dec):    # a column of n bytes a record, after the bytes of the leaves before it
    global rec
    o = rec
    rec += n
    return lambda i: dec(payload[i * rec + o:i * rec + o + n] if row else payload[cnt * o + i * n:cnt * o + i * n + n])

def struct():    # after {: name, field, ..., }
    kv = items(None, '}', lambda: (key(), field()))
    return lambda i: obj([(k, f(i)) for k, f in kv])

def field():    # a schema type: fixed, T, Z, S/H with a length, {...}, [...], dictionary or offset table
    m = take1()
    if m in SZ: return leaf(SZ[m], lambda b: num(m, b))
    if m == 'T': return leaf(1, lambda b: 'true' if b == b'T' else 'false')
    if m == 'Z': return lambda i: 'null'
    if m in ('S', 'H'): return leaf(uint(), lambda b: quote(b.rstrip(b'\0'), m))
    if m == '{': return struct()
    if m != '[': die('invalid schema marker ' + mk(m))
    if not eat('$'):
        e = items(None, ']', field)
        return lambda i: arr([x(i) for x in e])
    t = take1()
    if t in ('S', 'H'):    # [$S#n str...: a dictionary, the record holds an index
        if not eat('#'): die('a dictionary without a count')
        w = items(uint(), '', lambda: quote(take(uint()), t))
        it = 'U' if len(w) < 256 else 'u' if len(w) < 65536 else 'm' if len(w) < 2**32 else 'M'
        return leaf(SZ[it], lambda b: w[raw(it, b)] if raw(it, b) < len(w) else 'null')
    if not (t in INT and eat(']')): die('invalid offset type ' + mk(t))
    o, s = [], [b'']    # [$t]: an offset table, the record holds an index
    OFF.append((t, o, s))
    def dec(b):
        k = raw(t, b)
        if k >= cnt: die('a string index out of range')
        return quote(s[0][o[k]:o[k + 1]])
    return leaf(SZ[t], dec)

R = {k: re.compile(v, re.S) for k, v in dict(ws=rb'\s*', num=rb'(-?[\d.eE+-]+|true|false|null)', open=rb'[\[{]',
     str=rb'"([^"\\]*(?:\\.[^"\\]*)*)"', close=rb'\s*[\]}]', comma=rb'\s*,', colon=rb'\s*:', end=rb'\s*\Z').items()}
jp = 0
def match(k):    # match the pattern k at jp, moving past it
    global jp
    m = R[k].match(buf, jp)
    if m: jp = m.end()
    return m

def json():    # one JSON value at jp, printed as BJData is
    match('ws')
    m = match('num')
    if m: return m[1].decode()
    m = match('str')
    if m: return '"' + cut(utf8(m[1])) + '"'
    m = match('open') or die('not JSON')
    o, v = m[0] == b'{', []
    while not match('close'):
        if v: match('comma')
        k = json()
        if o:
            match('colon') or die('not JSON')
            k = (k, json())
        v.append(k)
    return obj(v) if o else arr(cap(v))

if re.match(rb'\s*[\[{]', buf):    # JSON, if it parses
    v = []
    try:
        while not match('end'): v.append(json())
    except (Err, RecursionError):
        v = []
    if v:
        print('\n'.join(v))
        sys.exit()
try:    # BJData: one or more values
    while skipN() != '': print(value())
except Exception as e:
    print('Error at %d: %s' % (pos, e if isinstance(e, Err) else '%s: %s' % (type(e).__name__, e)))
    for o in range(max(pos - 32, 0), min(pos + 64, len(buf)), 16):
        c = buf[o:o + 16]
        print('  %06d: %-32s  %s' % (o, c.hex(), ''.join(chr(x) if 32 <= x < 127 else '.' for x in c)))
    sys.exit(1)
