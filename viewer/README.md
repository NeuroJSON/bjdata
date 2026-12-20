# njv: BJData viewers

`njv` prints the outline of a BJData (Draft 4), UBJSON or JSON file: every value as indented,
JSON-like text, with long arrays, strings and structures of arrays shortened, so that the layout of
even a large file can be seen at a glance. Values are read as this specification says, and a file
that breaks it is reported at the byte where it does, with a hex dump of the bytes around it.

The same viewer comes in three languages, and all three print the same text:

| File     | Language   | Run it with                    |
|----------|------------|--------------------------------|
| `njv`    | Perl 5     | `njv file.bjd`                 |
| `njv.py` | Python 3   | `python3 njv.py file.bjd`      |
| `njv.js` | JavaScript | `node njv.js file.bjd`         |

`njv.js` also works as a module, `require('./njv.js')(bytes, {maxData: 100})`, or in a web page
loaded with `<script src="njv.js">`, as the global function `njv(bytes, options)`; both return the
text.

## Options

- `--max-data N`: a container of more than N items shows its first 4 (default 100)
- `--max-str N`: a string of more than N characters keeps its first and last N/2 (default 200)
- `--debug`: also print the byte offset and marker of each value as it is read
- `--big-endian`, `--be`: read UBJSON (or BJData Draft 1)

## Example

```
$ njv data.bjd --max-str 40
# File: data.bjd (13656 bytes)

{
  "big": <1000 values: [0,1,2,3]...>,
  "untyped": [0, 1, 2, 3, ... (296 more)],
  "soa": <SOA row dims=[500]> [
    {
      "x": 0
    },
    {
      "x": 1
    },
    {
      "x": 2
    },
    {
      "x": 3
    },
    ... (496 more)
  ],
  "text": "xxxxxxxxxxxxxxxxxxxx...xxxxxxxxxx0123456789"
}
```

The header of each script lists every notation of the output and the errors it reports.
These viewers are also part of [neuroj](https://github.com/NeuroJSON/neuroj), in its `bin` folder.
