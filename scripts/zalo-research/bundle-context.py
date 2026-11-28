# Prints the text around each regex match in a minified bundle file.
# Usage: python3 bundle-context.py FILE REGEX [before=200] [after=400] [limit=20]
import sys, re
path, pat = sys.argv[1], sys.argv[2]
before = int(sys.argv[3]) if len(sys.argv) > 3 else 200
after = int(sys.argv[4]) if len(sys.argv) > 4 else 400
limit = int(sys.argv[5]) if len(sys.argv) > 5 else 20
s = open(path, encoding="utf-8", errors="replace").read()
for n, m in enumerate(re.finditer(pat, s)):
    if n >= limit: break
    print(f"=== @{m.start()}")
    print(s[max(0, m.start()-before): m.end()+after])
