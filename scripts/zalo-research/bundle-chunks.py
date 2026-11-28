# Lists the lazy chunk URLs of Zalo Web from its render.<hash>.js entry file.
# Usage: python3 bundle-chunks.py render.js > urls.txt
import re, sys, json
src = open(sys.argv[1]).read()
i = src.find('"lazy/"+(')
seg = src[i:i+20000]
names = dict(re.findall(r'(\d+):"([^"]+)"', seg[:seg.find('}[e]')]))
rest = seg[seg.find('}[e]||e)+"."+{')+len('}[e]||e)+"."+{'):]
hashes = dict(re.findall(r'(\d+):"([0-9a-f]{20})"', rest[:rest.find('}')]))
for k, h in hashes.items():
    print(f"https://zalo-chat-static.zadn.vn/v1/lazy/{names.get(k, k)}.{h}.js")
