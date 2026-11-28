# Prints protobuf field numbers and types from a bundled google-protobuf module.
# Usage: python3 bundle-proto-schema.py sync-v2-worker.js MODULE_ID
import re, sys
s = open(sys.argv[1], encoding="utf-8", errors="replace").read()
mod = sys.argv[2]
i = s.find('"%s":function' % mod)
if i < 0: i = s.find('%s:function' % mod)
seg = s[i:i+150000]
for m in re.finditer(r'proto\.([\w.]+)\.deserializeBinaryFromReader=function\(\w+,\w+\)\{(.*?)\.skipField\(\)', seg):
    name, body = m.group(1), m.group(2)
    out = []
    for c in body.split('case ')[1:]:
        num = re.match(r'(\d+)', c).group(1)
        typ = re.search(r'\.read(\w+)\(', c)
        msg = re.search(r'new proto\.([\w.]+)', c)
        st = re.search(r'\.(?:set|add)(\w+)\(', c)
        out.append(f"{num}:{st.group(1) if st else '?'}:{('msg '+msg.group(1).split('.')[-1]) if msg else (typ.group(1) if typ else '?')}")
    print(name.split('.',1)[1], ' | '.join(out))
