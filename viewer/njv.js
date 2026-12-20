#!/usr/bin/env node
/**
 * njv.js - print the outline of a BJData (Draft 4), UBJSON or JSON file; a JavaScript port of njv
 *
 *   node njv.js file.bjd [--max-data 100] [--max-str 200] [--debug] [--big-endian]
 *
 * As a module: const njv = require('./njv.js'); console.log(njv(bytes, {maxData: 100}));
 * In a web page (<script src="njv.js">): the global njv(bytes, options) returns the same text.
 * Options: maxData (100), maxStr (200), debug (false), bigEndian (false), as the command-line
 * options below; bytes is a Uint8Array, an ArrayBuffer or an array of byte values.
 *
 * Prints each top-level value of the file as indented, JSON-like text, keeping only the start of
 * long data, so that the layout of even a large file can be seen at a glance. Every value is read
 * as the specification says, so the outline is exact, and a file that breaks the specification is
 * reported where it does, not guessed at.
 *
 * Options
 *   --max-data N        a container of more than N items shows its first 4 (default 100)
 *   --max-str N         a string of more than N characters keeps its first and last N/2 (default 200)
 *   --debug             also print the byte offset and marker of each value as it is read
 *   --big-endian, --be  read UBJSON (or BJData Draft 1): big-endian numbers, and typed
 *                       containers of any type
 *
 * Input
 *   BJData Draft 4 (https://github.com/NeuroJSON/bjdata): little-endian numbers, one or more
 *   top-level values, no-op (N) markers skipped wherever the specification allows them.
 *   JSON, if the file starts with [ or { and parses as one or more JSON values (NDJSON too):
 *   shown the same way, with the keys in their original order.
 *
 * Output
 *   null, true, false, 3.5       as in JSON; float32 (d) with 7 significant digits; NaN, Inf, -Inf
 *   "text"                       strings (S) and chars (C), UTF-8 if valid, else Latin-1, with
 *                                \" \\ \n \t \r escaped and other control characters as \uXXXX
 *   3.14159265358979323846       high-precision numbers (H), unquoted
 *   [1, 2, 3]                    a list: on one line if short and flat, else an item a line
 *   {"key": value}               an object, written with one member a line
 *   ... (N more)                 the items past the first 4 of a list, object or SoA longer
 *                                than --max-data
 *   <N values: [0,1,2,3]...>     a typed 1-D array longer than --max-data
 *   <[2 3 4] col: [...]>         a typed N-D array (#[dims] or #[[dims]]): its dims, row- or
 *                                column-major (row, col), and its values in stored order
 *   <SOA row dims=[3]> [...]     a structure of arrays ([${schema}#n row-major, {${schema}#n
 *                                column-major), shown as records; fixed strings, dictionaries
 *                                ([$S#n ...) and offset tables ([$U]) decoded
 *   <epoch_s: 1705314600>        a reserved extension type (E), decoded: epoch_s, epoch_us,
 *                                epoch_ns, date, time_s, datetime_us, timedelta_us, complex64,
 *                                complex128, uuid
 *   <ext:99:616263>              any other extension type: its id and payload in hex
 *
 * Errors
 *   Reading stops at the first byte that breaks the specification, printing "Error at <offset>:
 *   <reason>" and a hex dump of the bytes around it, with exit code 1. Errors include counts or
 *   lengths past the end of the data, unknown or invalid markers, typed containers without a
 *   count, no-ops where none is allowed, SoA records of 0 bytes and invalid offset tables.
 *
 * Examples
 *   node njv.js data.bjd                             the outline, up to 100 items a container
 *   node njv.js data.bjd --max-data 10 --max-str 40  a shorter outline
 *   node njv.js data.ubj --be                        a UBJSON file
 *   node njv.js data.json                            a JSON file, shown the same way
 *
 * The Perl njv, njv.py (Python 3) and njv.js (Node.js, or a web page) are the same program and
 * print the same text.
 *
 * Copyright (c) 2026 Qianqian Fang <q.fang at neu.edu>. BSD 3-Clause License (see LICENSE).
 */
(function (root, factory) {
    var njv = factory();
    if (typeof module === 'object' && module.exports) {
        module.exports = njv;
        if (typeof require === 'function' && require.main === module) njv.main(process.argv.slice(2));
    } else {
        root.njv = njv;
    }
}(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    function run(data, opt) {    // returns {text, ok}
        opt = opt || {};
        var MAXD = opt.maxData !== undefined ? opt.maxData : 100, MAXS = opt.maxStr !== undefined ? opt.maxStr : 200;
        var BIG = !!opt.bigEndian, buf = data instanceof Uint8Array ? data : new Uint8Array(data);
        var dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength), out = [];

        // DataView readers and sizes of the fixed-size types; bigEndian reads UBJSON (and BJData Draft 1)
        var M = {i: 'Int8', U: 'Uint8', I: 'Int16', u: 'Uint16', l: 'Int32', m: 'Uint32', L: 'BigInt64', M: 'BigUint64',
                 h: 'Uint16', d: 'Float32', D: 'Float64', C: 'Uint8', B: 'Uint8'};
        var SZ = {i: 1, U: 1, I: 2, u: 2, l: 4, m: 4, L: 8, M: 8, h: 2, d: 4, D: 8, C: 1, B: 1};
        var INT = /^[iUIulmLM]$/;

        // reserved extension types: name, payload bytes, display function of the DataView at the payload
        function f7(x) { return g(x, 7); }
        var EXT = {1: ['epoch_s', 4, function (v) { return '' + v.getUint32(0, true); }],
            2: ['epoch_us', 8, function (v) { return '' + v.getBigInt64(0, true); }],
            3: ['epoch_ns', 12, function (v) { return v.getBigInt64(0, true) + '.' + ('00000000' + v.getUint32(8, true)).slice(-9); }],
            4: ['date', 4, function (v) { return v.getInt16(0, true) + '-' + d2(v.getUint8(2)) + '-' + d2(v.getUint8(3)); }],
            5: ['time_s', 4, function (v) { return d2(v.getUint8(0)) + ':' + d2(v.getUint8(1)) + ':' + d2(v.getUint8(2)); }],
            6: ['datetime_us', 8, function (v) { return '' + v.getBigInt64(0, true); }],
            7: ['timedelta_us', 8, function (v) { return '' + v.getBigInt64(0, true); }],
            8: ['complex64', 8, function (v) { return f7(v.getFloat32(0, true)) + g(v.getFloat32(4, true), 7, '+') + 'i'; }],
            9: ['complex128', 16, function (v) { return g(v.getFloat64(0, true), 15) + g(v.getFloat64(8, true), 15, '+') + 'i'; }],
            10: ['uuid', 16, function (v, r) { var h = hex(r); return [h.slice(0, 8), h.slice(8, 12), h.slice(12, 16), h.slice(16, 20), h.slice(20)].join('-'); }]};

        var PRE = MAXD < 4 ? MAXD : 4;    // values shown of a container longer than maxData
        var pos = 0, depth = 0;
        var row = false, rec = 0, cnt = 0, payload = 0, OFF = [];    // the SoA being read

        function die(msg) { var e = new Error(msg); e.njv = true; throw e; }
        function d2(x) { return (x < 10 ? '0' : '') + x; }
        function hex(r) { var s = ''; for (var i = 0; i < r.length; i++) s += (r[i] < 16 ? '0' : '') + r[i].toString(16); return s; }
        function rep(s, n) { return n > 0 ? new Array(n + 1).join(s) : ''; }

        function g(x, p, plus) {    // C's %.<p>g, with Perl's names of the non-finite numbers
            var s;
            if (x !== x) s = 'NaN';
            else if (!isFinite(x)) s = x < 0 ? '-Inf' : 'Inf';
            else if (x === 0) s = 1 / x < 0 ? '-0' : '0';
            else {
                var e = +x.toExponential(p - 1).split('e')[1];
                if (e < -4 || e >= p) {
                    s = x.toExponential(p - 1).replace(/\.?0+e/, 'e').replace(/e([+-])(\d)$/, 'e$10$2');
                } else {
                    s = x.toFixed(p - 1 - e);
                    if (s.indexOf('.') >= 0) s = s.replace(/\.?0+$/, '');
                }
            }
            return (plus && s[0] !== '-' ? '+' : '') + s;
        }
        function nv(x) { return x === 0 ? '0' : g(x, 15); }    // a float as Perl prints it

        function half(v) {    // IEEE 754 half precision
            var s = v >> 15, e = v >> 10 & 31, f = v & 1023;
            if (e === 31) return f ? NaN : s ? -Infinity : Infinity;
            return (s ? -1 : 1) * (e ? 1024 + f : 2 * f) * Math.pow(2, e - 25);
        }

        // reading bytes
        function fits(n) { if (n > buf.length - pos) die('a count larger than the data'); }
        function take(n) { fits(n); pos += n; return pos - n; }    // the offset of the n bytes taken
        function bytes(n) { var o = take(n); return buf.subarray(o, o + n); }
        function take1() { return String.fromCharCode(buf[take(1)]); }
        function peek() { return pos < buf.length ? String.fromCharCode(buf[pos]) : ''; }
        function eat(c) { if (peek() !== c) return false; pos++; return true; }    // consume c if it is next
        function skipN() { while (buf[pos] === 78) pos++; return peek(); }    // skip no-ops, return the next byte
        function mk(c) { return /^[!-~]$/.test(c) ? "'" + c + "'" : '0x' + hex([c ? c.charCodeAt(0) : 0]); }
        function prod(d) { var n = 1; for (var i = 0; i < d.length; i++) n *= d[i]; return n; }

        function raw(t, at) {    // the number of type t at offset at, or taken from the input
            if (at === undefined) at = take(SZ[t]);
            var v = dv['get' + M[t]](at, !BIG);
            return t === 'h' ? half(v) : v;
        }
        function int(t, at) { return Number(raw(t, at)); }

        function num(t, at) {    // a value of fixed-size type t, as text
            var v = raw(t, at);
            return t === 'h' || t === 'D' ? nv(v) : t === 'd' ? g(v, 7) : t === 'C' ? quote([v]) : '' + v;
        }

        function uint() {    // an integer with its marker: a count, length or dimension
            var t = take1();
            if (!INT.test(t)) die('expected an integer, found ' + mk(t));
            var v = int(t);
            if (v < 0) die('negative count ' + v);
            return v;
        }

        // text
        var ESC = {'\n': '\\n', '\t': '\\t', '\r': '\\r'};
        function latin1(r) {
            var s = '';
            for (var i = 0; i < r.length; i += 32768) s += String.fromCharCode.apply(null, r.subarray ? r.subarray(i, i + 32768) : r.slice(i, i + 32768));
            return s;
        }
        var UTF8 = typeof TextDecoder !== 'undefined' ? new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}) : null;
        function utf8(r) {
            for (var i = 0; i < r.length && r[i] < 128; i++);
            if (i === r.length || !UTF8) return latin1(r);
            try { return UTF8.decode(r instanceof Uint8Array ? r : new Uint8Array(r)); } catch (e) { return latin1(r); }
        }
        function cut(s) {
            if (s.length <= MAXS) return s;
            var c = Array.from(s), h = Math.trunc(MAXS / 2);
            return c.length > MAXS ? c.slice(0, h).join('') + '...' + c.slice(-h).join('') : s;
        }

        function quote(r, m) {    // bytes as a quoted string (UTF-8 if valid, else Latin-1); H, a big number, unquoted
            var s = cut(utf8(r));
            if (m === 'H') return s;
            return '"' + s.replace(/["\\]/g, '\\$&').replace(/[\x00-\x1f]/g, function (c) {
                return ESC[c] || '\\u' + ('000' + c.charCodeAt(0).toString(16)).slice(-4);
            }) + '"';
        }
        function key() { return quote(bytes(uint())); }
        function ind(s) { return s.replace(/\n/g, '\n  '); }
        function more(n, l) { return n > l.length ? l.concat(['... (' + (n - l.length) + ' more)']) : l; }    // l of n items
        function cap(l) { return more(l.length, l.length > MAXD ? l.slice(0, PRE) : l); }

        function arr(l) {    // a list: on one line if short and flat, else an item a line
            var s = '[' + l.join(', ') + ']';
            return l.length <= 10 && (s.length < 80 || Array.from(s).length < 80) && s.indexOf('\n') < 0 ? s
                : '[\n' + l.map(function (x) { return '  ' + ind(x); }).join(',\n') + '\n]';
        }

        function obj(kv) {    // [name, value] pairs: a member a line
            if (!kv.length) return '{}';
            return '{\n' + cap(kv.map(function (p) { return p[0] + ': ' + ind(p[1]); })).map(function (x) { return '  ' + x; }).join(',\n') + '\n}';
        }

        // values
        function value(m) {    // one value: its marker is read, or is m in a typed container
            if (m === undefined) m = take1();
            if (opt.debug) out.push('# ' + ('     ' + pos).slice(-6) + ': ' + rep('  ', depth) + mk(m));
            if (m === 'Z') return 'null';
            if (m === 'T') return 'true';
            if (m === 'F') return 'false';
            if (SZ[m]) return num(m);
            if (m === 'S' || m === 'H') return quote(bytes(uint()), m);
            if (m === 'E') return ext();
            if (m === '[' || m === '{') return container(m);
            die('unknown marker ' + mk(m));
        }

        function ext() {    // [E][type id][length][payload]
            var id = uint(), n = uint(), r = bytes(n), e = EXT[id];
            if (e && n === e[1]) return '<' + e[0] + ': ' + e[2](new DataView(buf.buffer, buf.byteOffset + pos - n, n), r) + '>';
            return '<ext:' + id + ':' + hex(r) + '>';
        }

        function items(n, end, f) {    // n items, or items up to the byte end; no-ops before each are skipped
            var v = [];
            if (n !== undefined) {
                fits(n);
                for (var i = 0; i < n; i++) { skipN(); v.push(f()); }
                return v;
            }
            while (skipN() !== end) v.push(f());
            pos++;
            return v;
        }

        function count() {    // after #: [undefined, [n]], or N-D dims: ['row', dims] for [dims], ['col', dims] for [[dims]]
            if (!eat('[')) return [undefined, [uint()]];
            var col = eat('['), d = dims();
            if (col && !eat(']')) die('expected ] after the dims');
            return [col ? 'col' : 'row', d];
        }

        function dims() {    // after [: integers, typed ($) and counted (#), counted, or up to ]
            var t = eat('$') ? take1() : undefined, n = eat('#') ? uint() : undefined;
            if (t === undefined) return items(n, ']', uint);
            if (n === undefined || !INT.test(t)) die('invalid dims type ' + mk(t));
            fits(n * SZ[t]);
            var d = [];
            for (var i = 0; i < n; i++) d.push(int(t));
            return d;
        }

        function container(c) {    // after [ or {: an array or object, optionally with a type ($) and count (#)
            var o = c === '{';
            depth++;
            try {
                var t = eat('$') ? take1() : undefined;
                if (t === '{' && !BIG) return soa(!o);
                if (t !== undefined && !SZ[t] && !BIG) die('invalid container type ' + mk(t));
                var nc = eat('#') ? count() : [undefined, []], nd = nc[0], d = nc[1];
                if (t !== undefined && !d.length) die('a typed container without a count');
                if (o) return obj(items(d[0], '}', function () { return [key(), value(t)]; }));
                if (t !== undefined) return typed(t, nd, d);
                return arr(cap(items(d[0], ']', function () { return value(); })));
            } finally {
                depth--;
            }
        }

        function typed(t, nd, d) {    // an array of type t and dims d, N-D if nd (row or col)
            var n = prod(d), v = [], i;
            fits(n * (SZ[t] || (/^[TFZ]$/.test(t) ? 0 : 1)));
            if (!SZ[t]) { for (i = 0; i < n; i++) v.push(value(t)); return arr(cap(v)); }    // UBJSON: any type, no markers
            for (i = 0; i < (n > MAXD ? PRE : n); i++) v.push(num(t));
            pos += (n - v.length) * SZ[t];
            if (!nd && v.length === n) return arr(v);
            return '<' + (nd ? '[' + d.join(' ') + '] ' + nd : n + ' values') + ': [' + v.join(',') + (v.length < n ? ']...>' : ']>');
        }

        // structure of arrays: the schema becomes closures giving the text of record i
        function soa(r) {    // after [${ or {${: row-major for [, column-major for {
            var saved = [row, rec, cnt, payload, OFF];
            row = r; rec = 0; OFF = [];
            try {
                var f = struct();
                if (!rec) die('a SoA record of 0 bytes');
                if (!eat('#')) die('a SoA without a count');
                var d = count()[1], v = [], i;
                cnt = prod(d);
                payload = take(cnt * rec);
                OFF.forEach(function (x) {    // offset tables and string buffers follow the records, in schema order
                    fits((cnt + 1) * SZ[x.t]);
                    for (var j = 0; j <= cnt; j++) x.o.push(int(x.t));
                    for (j = 0; j < cnt; j++) if (x.o[j] > x.o[j + 1]) die('a decreasing string offset');
                    x.s = take(x.o[cnt]);
                });
                for (i = 0; i < (cnt > MAXD ? PRE : cnt); i++) v.push(f(i));
                return '<SOA ' + (row ? 'row' : 'column') + ' dims=[' + d.join(' ') + ']> ' + arr(more(cnt, v));
            } finally {
                row = saved[0]; rec = saved[1]; cnt = saved[2]; payload = saved[3]; OFF = saved[4];
            }
        }

        function leaf(n, dec) {    // a column of n bytes a record, after the bytes of the leaves before it; dec gets the offset
            var o = rec;
            rec += n;
            return function (i) { return dec(payload + (row ? i * rec + o : cnt * o + i * n), n); };
        }

        function struct() {    // after {: name, field, ..., }
            var kv = items(undefined, '}', function () { return [key(), field()]; });
            return function (i) { return obj(kv.map(function (p) { return [p[0], p[1](i)]; })); };
        }

        function field() {    // a schema type: fixed, T, Z, S/H with a length, {...}, [...], dictionary or offset table
            var m = take1();
            if (SZ[m]) return leaf(SZ[m], function (at) { return num(m, at); });
            if (m === 'T') return leaf(1, function (at) { return buf[at] === 84 ? 'true' : 'false'; });
            if (m === 'Z') return function () { return 'null'; };
            if (m === 'S' || m === 'H') return leaf(uint(), function (at, n) {
                while (n > 0 && buf[at + n - 1] === 0) n--;
                return quote(buf.subarray(at, at + n), m);
            });
            if (m === '{') return struct();
            if (m !== '[') die('invalid schema marker ' + mk(m));
            if (!eat('$')) {
                var e = items(undefined, ']', field);
                return function (i) { return arr(e.map(function (x) { return x(i); })); };
            }
            var t = take1();
            if (t === 'S' || t === 'H') {    // [$S#n str...: a dictionary, the record holds an index
                if (!eat('#')) die('a dictionary without a count');
                var w = items(uint(), '', function () { return quote(bytes(uint()), t); });
                var it = w.length < 256 ? 'U' : w.length < 65536 ? 'u' : w.length < 4294967296 ? 'm' : 'M';
                return leaf(SZ[it], function (at) { var k = int(it, at); return k < w.length ? w[k] : 'null'; });
            }
            if (!(INT.test(t) && eat(']'))) die('invalid offset type ' + mk(t));
            var x = {t: t, o: [], s: 0};    // [$t]: an offset table, the record holds an index
            OFF.push(x);
            return leaf(SZ[t], function (at) {
                var k = int(t, at);
                if (k >= cnt) die('a string index out of range');
                return quote(buf.subarray(x.s + x.o[k], x.s + x.o[k + 1]));
            });
        }

        // JSON, read with sticky patterns over the bytes as Latin-1 text
        var txt, jp = 0, R = {ws: /[ \t\n\r\f\v]*/y, num: /(-?[\d.eE+-]+|true|false|null)/y, open: /[\[{]/y,
            str: /"([^"\\]*(?:\\[\s\S][^"\\]*)*)"/y, close: /[ \t\n\r\f\v]*[\]}]/y, comma: /[ \t\n\r\f\v]*,/y,
            colon: /[ \t\n\r\f\v]*:/y, end: /[ \t\n\r\f\v]*$/y};
        function match(k) {    // match the pattern k at jp, moving past it
            R[k].lastIndex = jp;
            var m = R[k].exec(txt);
            if (m) jp = R[k].lastIndex;
            return m;
        }

        function json() {    // one JSON value at jp, printed as BJData is
            match('ws');
            var m = match('num');
            if (m) return m[1];
            if ((m = match('str'))) return '"' + cut(utf8(Uint8Array.from(m[1], function (c) { return c.charCodeAt(0); }))) + '"';
            m = match('open') || die('not JSON');
            var o = m[0] === '{', v = [], k;
            while (!match('close')) {
                if (v.length) match('comma');
                k = json();
                if (o) {
                    match('colon') || die('not JSON');
                    k = [k, json()];
                }
                v.push(k);
            }
            return o ? obj(v) : arr(cap(v));
        }

        var i = 0;
        while (i < buf.length && /[ \t\n\r\f\v]/.test(String.fromCharCode(buf[i]))) i++;
        if (buf[i] === 91 || buf[i] === 123) {    // JSON, if it parses
            txt = typeof Buffer !== 'undefined' ? Buffer.from(buf.buffer, buf.byteOffset, buf.length).toString('latin1') : latin1(buf);
            var v = [];
            try { while (!match('end')) v.push(json()); } catch (e) { v = []; }
            if (v.length) return {text: v.join('\n'), ok: true};
        }
        try {    // BJData: one or more values
            while (skipN() !== '') out.push(value());
        } catch (e) {
            out.push('Error at ' + pos + ': ' + (e.njv ? e.message : e.name + ': ' + e.message));
            for (var o = pos > 32 ? pos - 32 : 0; o < pos + 64 && o < buf.length; o += 16) {
                var c = buf.subarray(o, o + 16);
                out.push('  ' + ('00000' + o).slice(-6) + ': ' + (hex(c) + rep(' ', 32)).slice(0, 32) + '  '
                    + Array.prototype.map.call(c, function (x) { return x >= 32 && x < 127 ? String.fromCharCode(x) : '.'; }).join(''));
            }
            return {text: out.join('\n'), ok: false};
        }
        return {text: out.join('\n'), ok: true};
    }

    function njv(bytes, opt) { return run(bytes, opt).text; }

    njv.main = function (argv) {
        var opt = {}, files = [];
        for (var i = 0; i < argv.length; i++) {
            var a = argv[i];
            if (a === '--max-data') opt.maxData = parseInt(argv[++i], 10);
            else if (a === '--max-str') opt.maxStr = parseInt(argv[++i], 10);
            else if (a === '--debug') opt.debug = true;
            else if (a === '--big-endian' || a === '--be') opt.bigEndian = true;
            else files.push(a);
        }
        if (!files.length) {
            process.stderr.write('Usage: njv.js <file> [--max-data N] [--max-str N] [--debug] [--big-endian]\n');
            process.exit(1);
        }
        var data = require('fs').readFileSync(files[0]), r = run(new Uint8Array(data.buffer, data.byteOffset, data.length), opt);
        process.stdout.write('# File: ' + files[0] + ' (' + data.length + ' bytes)\n\n' + (r.text ? r.text + '\n' : ''));
        if (!r.ok) process.exitCode = 1;
    };

    return njv;
}));
