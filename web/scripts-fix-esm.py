"""
tsc leaves import specifiers exactly as written, and the source writes
them the way a bundler wants -- './series', not './series.js'. A browser
loading real ES modules needs the extension. One pass adds it.

This is the entire build step for the no-framework build: tsc, then this.
No bundler, no transpiler, no config beyond tsconfig.lib.json.
"""
import os, re, sys

root = sys.argv[1]
pat = re.compile(r'(\bfrom\s+[\'"])(\.{1,2}/[^\'"]+?)([\'"])')
n = 0
for dirpath, _, files in os.walk(root):
    for f in files:
        if not f.endswith(".js"):
            continue
        p = os.path.join(dirpath, f)
        src = open(p, encoding="utf-8").read()

        def fix(m):
            global n
            spec = m.group(2)
            if spec.endswith(".js"):
                return m.group(0)
            # A specifier that names a directory resolves to its index.
            target = os.path.normpath(os.path.join(dirpath, spec))
            tail = "/index.js" if os.path.isdir(target) else ".js"
            n += 1
            return m.group(1) + spec + tail + m.group(3)

        out = pat.sub(fix, src)
        if out != src:
            open(p, "w", encoding="utf-8", newline="\n").write(out)
print(f"rewrote {n} import specifiers")
