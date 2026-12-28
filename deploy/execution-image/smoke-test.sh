#!/usr/bin/env bash
# Checks a locally present execution image under the same posture as a real execution container
# (server/src/modules/runtime/docker-execution-backend.ts): no network, read-only root, no
# capabilities, non-root uid without a passwd entry, tmpfs /tmp and HOME. Never pulls.
#
# Usage: bash deploy/execution-image/smoke-test.sh <image>
set -euo pipefail

image=${1:?usage: smoke-test.sh <image>}
user=65534:65534

checks=$(cat <<'CHECKS'
set -euo pipefail
step() { printf '== %s\n' "$1"; }
# Every Noto CJK face embedded in a PDF must be the expected regional variant (sc, tc, ...).
expect_cjk() {
  local fonts
  fonts=$(pdffonts "$1" | grep -oE 'Noto(Sans|Serif|SansMono)CJK[a-z]+' | sort -u || true)
  echo "$1:" ${fonts}
  [ -n "${fonts}" ] || { echo "no Noto CJK font embedded in $1" >&2; return 1; }
  if grep -qvE "CJK$2\$" <<<"${fonts}"; then echo "$1 uses a Noto CJK variant other than $2" >&2; return 1; fi
}

step 'toolchain'
bash --version | head -n 1
rg --version | head -n 1 | grep -E '^ripgrep 15\.0\.0( |$)'
soffice --version
pdftoppm -v 2>&1 | head -n 1
curl --version | head -n 1
pandoc --version | head -n 1
python -I -c 'import pandas, openpyxl, docx, pptx; print("pandas", pandas.__version__, "openpyxl", openpyxl.__version__)'

step 'CJK fonts'
fc-list :lang=zh family | grep -i 'noto'
fc-match 'Calibri:charset=4e2d' family

step 'office conversion'
mkdir -p /tmp/smoke/out
cd /tmp/smoke
python -I - <<'PY'
import docx, openpyxl, pptx
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
document = docx.Document()
document.add_heading('季度经营报告', level=1)
document.add_paragraph('华东区收入同比增长 12%。')
document.save('report.docx')
workbook = openpyxl.Workbook()
workbook.active.append(['区域', '收入'])
workbook.active.append(['华东', 1200])
workbook.save('revenue.xlsx')
deck = pptx.Presentation()
slide = deck.slides.add_slide(deck.slide_layouts[1])
slide.shapes.title.text = '经营概览'
deck.save('overview.pptx')
# Text explicitly tagged Traditional Chinese keeps its regional variant.
traditional = docx.Document()
run = traditional.add_paragraph().add_run('繁體中文營運報告')
language = OxmlElement('w:lang')
language.set(qn('w:eastAsia'), 'zh-TW')
run._r.get_or_add_rPr().append(language)
traditional.save('traditional.docx')
PY
soffice --headless --convert-to pdf --outdir out report.docx revenue.xlsx overview.pptx traditional.docx
pdftotext out/report.pdf - | grep '季度经营报告'
pdftotext out/revenue.pdf - | grep '华东'
pdftotext out/overview.pdf - | grep '经营概览'
pdftotext out/traditional.pdf - | grep '繁體中文營運報告'
# Untagged Chinese renders with Simplified Chinese glyphs (fontconfig-cjk-sc.conf).
expect_cjk out/report.pdf sc
expect_cjk out/revenue.pdf sc
expect_cjk out/overview.pdf sc
expect_cjk out/traditional.pdf tc
pdftoppm -png -r 50 -singlefile out/report.pdf out/report
test -s out/report.png

step 'PDF with a predefined CJK encoding'
# Not embedded, no ToUnicode map: readable only through the poppler-data encoding tables.
python -I - <<'PY'
content = b'BT /F1 12 Tf 50 700 Td <' + '增值税发票'.encode('gbk').hex().encode() + b'> Tj ET'
objects = [
    b'<</Type/Catalog/Pages 2 0 R>>',
    b'<</Type/Pages/Kids[3 0 R]/Count 1>>',
    b'<</Type/Page/Parent 2 0 R/MediaBox[0 0 600 800]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>',
    b'<</Length %d>>\nstream\n' % len(content) + content + b'\nendstream',
    b'<</Type/Font/Subtype/Type0/BaseFont/SimSun/Encoding/GBK-EUC-H/DescendantFonts[6 0 R]>>',
    b'<</Type/Font/Subtype/CIDFontType2/BaseFont/SimSun/CIDSystemInfo<</Registry(Adobe)/Ordering(GB1)/Supplement 2>>/FontDescriptor 7 0 R>>',
    b'<</Type/FontDescriptor/FontName/SimSun/Flags 4/FontBBox[0 -200 1000 900]/ItalicAngle 0/Ascent 859/Descent -141/CapHeight 700/StemV 80>>',
]
data, offsets = b'%PDF-1.4\n', []
for number, body in enumerate(objects, 1):
    offsets.append(len(data))
    data += b'%d 0 obj\n' % number + body + b'\nendobj\n'
start = len(data)
data += b'xref\n0 %d\n0000000000 65535 f \n' % (len(objects) + 1)
data += b''.join(b'%010d 00000 n \n' % offset for offset in offsets)
data += b'trailer<</Size %d/Root 1 0 R>>\nstartxref\n%d\n%%%%EOF' % (len(objects) + 1, start)
open('gbk.pdf', 'wb').write(data)
PY
pdftotext gbk.pdf - | grep '增值税发票'

step 'text recognition'
# Models come with the package and the root is read-only, so this also proves nothing is downloaded.
pdftoppm -png -r 200 -singlefile out/report.pdf out/scan
python -I - <<'PY'
from rapidocr import RapidOCR
result = RapidOCR(params={'Global.use_cls': False, 'Global.log_level': 'error'})('out/scan.png')
text = ''.join(result.txts or ())
print(text)
assert '季度经营报告' in text and '12%' in text, 'text recognition did not read the page'
PY

step 'glob and grep'
rg --files --sort=modified /tmp/smoke | grep 'report.docx'
CHECKS
)

docker run --rm --pull never --network none --read-only --cap-drop ALL \
  --security-opt no-new-privileges --security-opt seccomp=builtin --init \
  --memory 1g --cpus 2 --pids-limit 256 --ulimit fsize=268435456:268435456 \
  --user "${user}" \
  --tmpfs /tmp:rw,nosuid,nodev,size=128m,mode=1777 \
  --tmpfs "/home/exec:rw,nosuid,nodev,size=256m,uid=${user%%:*},gid=${user##*:},mode=0700" \
  -e LANG=C.UTF-8 -e HOME=/home/exec -e TMPDIR=/tmp \
  -e PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
  --entrypoint bash "${image}" -c "${checks}"

echo "execution image smoke test passed: ${image}"
