"""Writes sample files for text-extraction.e2e.test.ts to the current directory. Runs in the execution image."""

import datetime
import subprocess
import zipfile

import docx
import openpyxl
from PIL import Image, ImageDraw, ImageFont


def book(name, rows, columns, sheets=1, unique=False):
    workbook = openpyxl.Workbook(write_only=True)
    for number in range(1, sheets + 1):
        sheet = workbook.create_sheet(f"明细{number}")
        sheet.append([f"列{column}" for column in range(columns)])
        for row in range(rows):
            sheet.append([f"文本{row}-{column}" if unique and column % 5 < 2 else row * column for column in range(columns)])
    workbook.save(name)


def pdf(name, content, resources=b"", extra=(), pages=1):
    """A minimal PDF written by hand: `extra` objects are numbered from 5, all pages show the same content."""
    count = 4 + len(extra)
    kids = [3, *range(count + 1, count + pages)]
    page = b"<</Type/Page/Parent 2 0 R/MediaBox[0 0 600 800]/Contents 4 0 R/Resources<<" + resources + b">>>>"
    objects = [
        b"<</Type/Catalog/Pages 2 0 R>>",
        b"<</Type/Pages/Kids[%s]/Count %d>>" % (b" ".join(b"%d 0 R" % kid for kid in kids), pages),
        page,
        b"<</Length %d>>\nstream\n" % len(content) + content + b"\nendstream",
        *extra,
        *[page] * (pages - 1),
    ]
    data, offsets = b"%PDF-1.4\n", []
    for number, body in enumerate(objects, 1):
        offsets.append(len(data))
        data += b"%d 0 obj\n" % number + body + b"\nendobj\n"
    start = len(data)
    data += b"xref\n0 %d\n0000000000 65535 f \n" % (len(objects) + 1)
    data += b"".join(b"%010d 00000 n \n" % offset for offset in offsets)
    data += b"trailer<</Size %d/Root 1 0 R>>\nstartxref\n%d\n%%%%EOF" % (len(objects) + 1, start)
    with open(name, "wb") as file:
        file.write(data)


book("small.xlsx", 50, 4)
book("large.xlsx", 49_000, 20, sheets=2)
book("unique.xlsx", 49_000, 20, sheets=2, unique=True)
book("sheets.xlsx", 5, 3, sheets=40)
book("wide.xlsx", 30, 8_000)

# As other programs write them: valid content, with styles or properties that openpyxl rejects.
workbook = openpyxl.Workbook()
workbook.active.append(["日期", datetime.date(2026, 1, 2)])
workbook.save("plain.xlsx")
STRICT = [
    (b"http://schemas.openxmlformats.org/spreadsheetml/2006/main", b"http://purl.oclc.org/ooxml/spreadsheetml/main"),
    (b"http://schemas.openxmlformats.org/officeDocument/2006/relationships", b"http://purl.oclc.org/ooxml/officeDocument/relationships"),
]
for name, part, changes in (
    ("fill.xlsx", "xl/styles.xml", [(b"<fills count=\"2\"><fill>", b"<fills count=\"3\"><fill/><fill>")]),
    ("color.xlsx", "xl/styles.xml", [(b'theme="1"', b'rgb="#FF0000"')]),
    ("properties.xlsx", "docProps/core.xml", [(b"T", b" at ")]),
    ("strict.xlsx", "", STRICT),
):
    with zipfile.ZipFile("plain.xlsx") as source, zipfile.ZipFile(name, "w") as target:
        changed = False
        for entry in source.namelist():
            data = source.read(entry)
            if part in entry:
                for before, after in changes:
                    changed = changed or before in data
                    data = data.replace(before, after)
            target.writestr(entry, data)
        assert changed, name

workbook = openpyxl.Workbook(write_only=True)
for number in range(30):
    sheet = workbook.create_sheet(f"表{number}")
    for row in range(10):
        sheet.append([1234567.25 + column for column in range(120)])
workbook.save("many-wide.xlsx")

document = docx.Document()
for _ in range(3000):
    document.add_paragraph("长文档内容" * 20)
document.save("long.docx")

document = docx.Document()
for number in range(400):
    document.add_paragraph(f"中文正文第 {number} 段，应收账款与库存。")
document.save("embedded.docx")
subprocess.run(["soffice", "--headless", "--convert-to", "pdf", "embedded.docx"], check=True, capture_output=True)
subprocess.run(
    ["soffice", "--headless", "--convert-to",
     'pdf:writer_pdf_Export:{"EncryptFile":{"type":"boolean","value":"true"},"DocumentOpenPassword":{"type":"string","value":"x"}}',
     "--outdir", "locked", "embedded.docx"], check=True, capture_output=True)
subprocess.run(
    ["soffice", "--headless", "--convert-to",
     'pdf:writer_pdf_Export:{"RestrictPermissions":{"type":"boolean","value":"true"},"PermissionPassword":{"type":"string","value":"x"},"Changes":{"type":"long","value":"0"}}',
     "--outdir", "restricted", "embedded.docx"], check=True, capture_output=True)

HELVETICA = b"<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>"
IMAGE = b"<</Type/XObject/Subtype/Image/Width 2/Height 2/ColorSpace/DeviceGray/BitsPerComponent 8/Length 4>>\nstream\nabcd\nendstream"
FULL_PAGE_IMAGE = b"q 600 0 0 800 0 0 cm /I Do Q BT /F 9 Tf 10 10 Td (%s) Tj ET"
BOTH = b"/Font<</F 5 0 R>>/XObject<</I 6 0 R>>"
pdf("scan.pdf", FULL_PAGE_IMAGE % b"WATERMARK 01", BOTH, [HELVETICA, IMAGE], 8)
pdf("slides.pdf", FULL_PAGE_IMAGE % b"Quarterly revenue grew twelve percent in East China region", BOTH, [HELVETICA, IMAGE], 8)
pdf("pages.pdf", b"BT /F 12 Tf 50 700 Td (page text here for testing) Tj ET", b"/Font<</F 5 0 R>>", [HELVETICA], 260)
pdf("brackets.pdf", b"BT " + b"[" * 4000 + b" ET")

TYPE0 = b"<</Type/Font/Subtype/Type0/BaseFont/SimSun/Encoding/%s/DescendantFonts[6 0 R]>>"
CID = (b"<</Type/Font/Subtype/CIDFontType2/BaseFont/SimSun/CIDSystemInfo"
       b"<</Registry(Adobe)/Ordering(%s)/Supplement 0>>/FontDescriptor 7 0 R>>")
DESCRIPTOR = (b"<</Type/FontDescriptor/FontName/SimSun/Flags 4/FontBBox[0 -200 1000 900]/ItalicAngle 0"
              b"/Ascent 859/Descent -141/CapHeight 700/StemV 80>>")
SHOWN = b"BT /F 12 Tf 50 700 Td <" + "增值税发票".encode("gbk").hex().encode() + b"> Tj ET"
pdf("gbk.pdf", SHOWN, b"/Font<</F 5 0 R>>", [TYPE0 % b"GBK-EUC-H", CID % b"GB1", DESCRIPTOR])
pdf("nomap.pdf", SHOWN, b"/Font<</F 5 0 R>>", [TYPE0 % b"Identity-H", CID % b"Identity", DESCRIPTOR])

# 600 MB unpacked.
with zipfile.ZipFile("bomb.xlsx", "w", zipfile.ZIP_DEFLATED) as archive:
    with archive.open("xl/worksheets/sheet1.xml", "w", force_zip64=True) as entry:
        for _ in range(600):
            entry.write(b"A" * 1048576)

# Pages as a scanner produces them: pictures only, slightly turned.
font_file = subprocess.run(["fc-match", "-f", "%{file}", "Noto Sans CJK SC"], check=True, capture_output=True, text=True).stdout
font = ImageFont.truetype(font_file, 30)
page = Image.new("RGB", (1654, 2339), "white")
draw = ImageDraw.Draw(page)
draw.text((200, 200), "本合同自双方签字盖章之日起生效，有效期为三年，期满前可以书面续签。", font=font, fill="black")
for row, cells in enumerate([("物料名称", "数量", "金额"), ("不锈钢法兰", "334", "66,539.48"), ("无缝钢管", "567", "316,340.64"), ("密封垫片", "53", "15,437.31")]):
    for column, cell in enumerate(cells):
        draw.text((220 + column * 420, 400 + row * 70), cell, font=font, fill="black")
page = page.rotate(0.8, fillcolor="white", resample=Image.Resampling.BICUBIC)
blank = Image.new("RGB", page.size, "white")
few = blank.copy()
draw = ImageDraw.Draw(few)
draw.text((300, 300), "编号 HT-48806", font=font, fill="black")
draw.text((700, 900), "908", font=font, fill="black")
columns = blank.copy()
draw = ImageDraw.Draw(columns)
draw.text((620, 150), "采购框架合同双栏排版补充条款", font=font, fill="black")
for side in range(2):
    for row in range(8):
        draw.text((120 + side * 780, 300 + row * 60), f"{'左右'[side]}栏第{'一二三四五六七八'[row]}行，双方应当按照约定履行义务", font=font, fill="black")
for name, pages in (
    ("recognized.pdf", [page, blank]),
    ("turned-180.pdf", [page.rotate(180)]),
    ("turned-90.pdf", [page.rotate(90, expand=True)]),
    ("turned-270.pdf", [page.rotate(-90, expand=True)]),
    # A few digits read upside down look like others: 908 as 806.
    ("few-turned.pdf", [few.rotate(180)]),
    ("columns.pdf", [columns]),
    ("strip.pdf", [page, Image.new("RGB", (400, 6000), "white")]),
    ("many-scans.pdf", [page, *[blank] * 11]),
    ("blank-scans.pdf", [blank]),
):
    pages[0].save(name, save_all=True, append_images=pages[1:], resolution=200)
