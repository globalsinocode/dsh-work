"""Extracts text from Office and PDF files for dsh-work (execution isolation plan 4.6, attachment parsing plan).

Runs in a disposable container from the execution image under the Python sandbox posture: no
network, read-only root, memory, CPU and time limits. Uploads and files produced in an execution
container may be crafted to attack a parser, so they are never parsed in the service process.

Usage: python -I -B extract_artifact_text.py [--recognize] <name>...
With --recognize the files are scanned PDFs, whose pages are read by text recognition (plan 4.8).
Writes /output/started first, which tells the service that a timeout is not the container runtime's fault.
Reads /input/<name> and writes, when text was found, /output/<index>.txt (UTF-8, at most MAX_TEXT_BYTES)
and then /output/<index>.json (metadata): finished files keep their result when a later one uses up the container. Text that leaves something out says so in its
first line with PARTIAL_MARK, and recognized text with RECOGNIZED_MARK; the Runtime instructions refer to that wording. The service validates
and caps everything it reads back.
"""

import datetime
import io
import itertools
import json
import math
import os
import posixpath
import re
import signal
import statistics
import subprocess
import sys
import threading
import time
import unicodedata
import warnings
import zipfile

MAX_TEXT_BYTES = 200 * 1024
PARTIAL_MARK = "仅含部分内容"
PARTIAL_NOTICE = f"（{PARTIAL_MARK}：文件较长，以下为开头部分；完整内容请读取原始文件。）"
MAX_SHEETS = 30
MAX_CELLS = 20_000
SAMPLE_ROWS = 100
MIN_SAMPLE_ROWS = 5
MAX_PDF_PAGES = 200
MAX_SLIDES = 300
MAX_UNZIPPED_BYTES = 512 * 1024 * 1024
MAX_TOOL_OUTPUT_BYTES = 8 * 1024 * 1024
# Below the service's 60 second limit, so a slow file is reported here instead of killing the container.
FILE_SECONDS = 45
# A PDF whose pages mostly carry images and hold fewer characters than this is a scan with a header or watermark.
SCANNED_MAX_CHARACTERS_PER_PAGE = 30
UNDECODABLE_RATIO = 0.1
RECOGNIZED_MARK = "由扫描件识别"
MAX_RECOGNIZED_PAGES = 10
# No new page is started when it would probably end after this many seconds; FILE_SECONDS still applies.
RECOGNITION_SECONDS = 40
# The long side of a rendered page in pixels: about 200 dpi for A4, whatever size the PDF claims.
PAGE_PIXELS = 2340
# Threads must match the CPU limit of the container: more of them are throttled and take several times longer.
RECOGNITION_THREADS = 2
# A longer strip, such as a long screenshot, would be shrunk beyond recognition and use up the memory.
MAX_PAGE_RATIO = 4
# Average confidence, from 0 to 1. Full upright pages reach 0.95 and more, upside-down ones stay below 0.8;
# with less text than this both are tried, as a few digits may read well either way.
UPRIGHT_CONFIDENCE = 0.88
UPRIGHT_CHARACTERS = 60
USABLE_CONFIDENCE = 0.75
# A page has two columns when each side has at least this many lines of at least this many characters.
COLUMN_LINES = 6
COLUMN_CHARACTERS = 12


class Unusable(Exception):
    """The file cannot become reference text; `code` is reported to the service."""

    def __init__(self, code):
        super().__init__(code)
        self.code = code


class OutOfTime(Unusable):
    """The time for one file is over."""


def size(text):
    return len(text.encode("utf-8", errors="replace"))


def cut(text, max_bytes):
    """The longest prefix within `max_bytes` that does not split a character."""
    encoded = text.encode("utf-8", errors="replace")
    if len(encoded) <= max_bytes:
        return text
    return encoded[:max(max_bytes, 0)].decode("utf-8", errors="ignore")


def limited(text, partial=False):
    """Whole text when it fits, otherwise its beginning; says so in the first line when anything is missing."""
    if not partial and size(text) <= MAX_TEXT_BYTES:
        return text
    head = cut(text, MAX_TEXT_BYTES - size(PARTIAL_NOTICE) - 2)
    # End with a whole line where one ends nearby: a number cut in half reads as another number.
    end = head.rfind("\n")
    if len(head) < len(text) and end > len(head) * 0.9:
        head = head[:end]
    return f"{PARTIAL_NOTICE}\n\n{head}"


def flat(value):
    """One cell or run of text on a single line."""
    if value is None:
        return ""
    if isinstance(value, bool):
        return "TRUE" if value else "FALSE"
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    if isinstance(value, (datetime.datetime, datetime.date, datetime.time)):
        return value.isoformat()
    # Array formulas are objects; their formula is in `text`.
    if not isinstance(value, (str, int, float)):
        value = getattr(value, "text", None) or value
    return re.sub(r"[\r\n\t]+", " ", str(value)).strip()


def check_archive(path):
    """zipfile never returns more than an entry's declared size, so the declared total bounds what is unpacked."""
    try:
        with zipfile.ZipFile(path) as archive:
            entries = archive.infolist()
    except zipfile.BadZipFile:
        raise Unusable("FILE_UNREADABLE")
    if sum(entry.file_size for entry in entries) > MAX_UNZIPPED_BYTES:
        raise Unusable("TOO_COMPLEX")


# ---- DOCX ----
#
# Walks the XML itself instead of using python-docx paragraphs and cells: those leave out content
# controls, tracked insertions and nested tables, and repeat merged cells.

# Properties hold no text (tab stops look like tabs); deleted and phonetic text is not body text;
# Fallback repeats the content of its Choice.
DOCX_SKIPPED = {"pPr", "rPr", "tblPr", "tblGrid", "sectPr", "del", "moveFrom", "rt", "Fallback"}


def local(element):
    return element.tag.rsplit("}", 1)[-1] if isinstance(element.tag, str) else ""


def attribute(element, name):
    return next((value for key, value in element.attrib.items() if key.rsplit("}", 1)[-1] == name), None)


def grid_count(element):
    value = attribute(element, "val") or "1"
    return min(max(int(value), 1), 64) if value.isdigit() else 1


def docx_text(element, out, in_cell):
    for child in element:
        name = local(child)
        if not name or name in DOCX_SKIPPED:
            continue
        if name == "t":
            out.append(child.text or "")
        elif name == "noBreakHyphen":
            out.append("-")
        elif name in ("tab", "ptab"):
            out.append(" " if in_cell else "\t")
        elif name in ("br", "cr"):
            out.append(" " if in_cell else "\n")
        elif name == "tbl":
            rows = docx_rows(child)
            out.append(f" {' / '.join(rows)} " if in_cell else "\n" + "\n".join(rows) + "\n")
        else:
            docx_text(child, out, in_cell)
            if name == "p":
                out.append(" " if in_cell else "\n")


def docx_descendants(element, name):
    """Rows of a table or cells of a row, also inside content controls, but not those of a nested table."""
    for child in element:
        tag = local(child)
        if tag == name:
            yield child
        elif tag and tag not in ("tbl", "tr", "tc") and tag not in DOCX_SKIPPED:
            yield from docx_descendants(child, name)


def docx_rows(table):
    """One line per row, cells separated by tabs; merged and skipped grid columns stay as empty cells."""
    rows = []
    for row in docx_descendants(table, "tr"):
        cells = []
        for properties in row:
            if local(properties) == "trPr":
                for item in properties:
                    if local(item) == "gridBefore" and (attribute(item, "val") or "1") != "0":
                        cells.extend([""] * grid_count(item))
        for cell in docx_descendants(row, "tc"):
            span = 1
            parts = []
            for child in cell:
                if local(child) == "tcPr":
                    span = next((grid_count(item) for item in child if local(item) == "gridSpan"), 1)
            docx_text(cell, parts, True)
            cells.append(re.sub(r"\s+", " ", "".join(parts)).strip())
            cells.extend([""] * (span - 1))
        rows.append("\t".join(cells))
    return rows


def docx_main_part(archive):
    from lxml import etree

    try:
        relations = etree.fromstring(archive.read("_rels/.rels"))
        for relation in relations:
            if (relation.get("Type") or "").endswith("/officeDocument"):
                return posixpath.normpath((relation.get("Target") or "").lstrip("/"))
    except (KeyError, etree.XMLSyntaxError):
        pass
    return "word/document.xml"


def extract_docx(path):
    from lxml import etree

    check_archive(path)
    parser = etree.XMLParser(resolve_entities=False, no_network=True, huge_tree=True)
    with zipfile.ZipFile(path) as archive:
        try:
            root = etree.fromstring(archive.read(docx_main_part(archive)), parser)
        except (KeyError, RuntimeError, zipfile.BadZipFile, etree.XMLSyntaxError):
            raise Unusable("FILE_UNREADABLE")
    out = []
    docx_text(root, out, False)
    text = "".join(out)
    return {"detected_type": "docx", "text": limited(text), "row_count": len(text.splitlines())}


# ---- XLSX ----

MAIN_NAMESPACE = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
# "Strict Open XML" workbooks hold the same content under other names, which openpyxl does not know.
STRICT_NAMESPACES = (
    (b"http://purl.oclc.org/ooxml/spreadsheetml/main", MAIN_NAMESPACE.encode()),
    (b"http://purl.oclc.org/ooxml/officeDocument/relationships",
     b"http://schemas.openxmlformats.org/officeDocument/2006/relationships"),
)


class Joined(io.RawIOBase):
    """`head` followed by the rest of `stream`."""

    def __init__(self, head, stream):
        super().__init__()
        self.head = head
        self.stream = stream

    def readable(self):
        return True

    def readinto(self, buffer):
        data = self.head[:len(buffer)] if self.head else self.stream.read(len(buffer))
        self.head = self.head[len(data):]
        buffer[:len(data)] = data
        return len(data)

    def close(self):
        self.stream.close()
        super().close()


class WorkbookArchive(zipfile.ZipFile):
    """The workbook as openpyxl should see it. It rejects a whole file over a color, fill or date it finds
    invalid, which other programs write and Excel accepts; none of them matter for the text."""

    def open(self, name, mode="r", pwd=None, *, force_zip64=False):
        stream = super().open(name, mode, pwd, force_zip64=force_zip64)
        path = name if isinstance(name, str) else name.filename
        if path == "xl/styles.xml":
            with stream:
                return io.BytesIO(number_formats(stream.read()))
        if not path.endswith((".xml", ".rels")):
            return stream
        # Namespaces are declared on the root element; relationship files repeat them but are small.
        head = stream.read(256 * 1024)
        for strict, common in STRICT_NAMESPACES:
            head = head.replace(strict, common)
        return io.BufferedReader(Joined(head, stream), 256 * 1024)


def number_formats(xml):
    """The style sheet reduced to number formats, which tell dates from numbers."""
    from lxml import etree

    sheet = etree.Element(f"{{{MAIN_NAMESPACE}}}styleSheet", nsmap={None: MAIN_NAMESPACE})
    formats = etree.SubElement(sheet, f"{{{MAIN_NAMESPACE}}}numFmts")
    styles = etree.SubElement(sheet, f"{{{MAIN_NAMESPACE}}}cellXfs")
    try:
        source = etree.fromstring(xml, etree.XMLParser(resolve_entities=False, no_network=True, huge_tree=True))
    except etree.XMLSyntaxError:
        return etree.tostring(sheet)
    for item in source.iterfind("{*}numFmts/{*}numFmt"):
        if (item.get("numFmtId") or "").isdigit() and item.get("formatCode"):
            etree.SubElement(formats, f"{{{MAIN_NAMESPACE}}}numFmt", numFmtId=item.get("numFmtId"), formatCode=item.get("formatCode"))
    for item in source.iterfind("{*}cellXfs/{*}xf"):
        number = item.get("numFmtId") or "0"
        etree.SubElement(styles, f"{{{MAIN_NAMESPACE}}}xf", numFmtId=number if number.isdigit() else "0")
    return etree.tostring(sheet)


def open_workbook(path):
    from openpyxl.reader.excel import ExcelReader

    reader = ExcelReader(path, read_only=True, keep_links=False)
    reader.archive.close()
    reader.archive = WorkbookArchive(path)
    # Document properties are not used, and an unusual date in them fails the whole file.
    reader.valid_files = [name for name in reader.valid_files if not name.startswith("docProps/")]
    reader.read()
    return reader.wb


class Sheet:
    """What a sheet holds in total, and the lines shown of it."""

    def __init__(self, title):
        self.title = title
        self.rows = 0
        self.cells = 0
        self.columns = 0
        self.lines = []


def count_sheet(book, source, sheet):
    """Counts used cells in the sheet XML: the declared range may be missing or wrong, and reading
    millions of cells as Python values takes several times longer."""
    from lxml import etree

    # A cell with a child element has a value, a formula or inline text; the others only carry a style.
    used = etree.XPath("count(*[*])")
    last = etree.XPath("string(*[*][last()]/@r)")
    with book._archive.open(source._worksheet_path) as xml:
        for _, row in etree.iterparse(xml, tag="{*}row", resolve_entities=False, no_network=True, huge_tree=True):
            cells = int(used(row))
            if cells:
                sheet.rows += 1
                sheet.cells += cells
                letters = re.match(r"[A-Z]{1,3}", last(row))
                sheet.columns = max(sheet.columns, column_number(letters.group()) if letters else len(row))
            row.clear()
            while row.getprevious() is not None:
                del row.getparent()[0]


def column_number(letters):
    number = 0
    for letter in letters:
        number = number * 26 + ord(letter) - 64
    return number


def sheet_rows(book, source, data_only, positions):
    """Used rows by position. `data_only` picks saved values or formulas; one open workbook serves both,
    a second one would load all texts twice."""
    book._data_only = data_only
    source.reset_dimensions()
    return itertools.islice(source.iter_rows(values_only=True), positions)


def read_lines(book, source, sheet, limit):
    """The first `limit` used rows: saved values, and the formula where no value was saved."""
    formulas = {}
    for position, row in enumerate(sheet_rows(book, source, False, None)):
        width = max((index + 1 for index, value in enumerate(row) if value not in (None, "")), default=0)
        if width:
            formulas[position] = row[:width]
            if len(formulas) >= min(limit, sheet.rows):
                break
    if not formulas:
        return
    for position, values in enumerate(sheet_rows(book, source, True, max(formulas) + 1)):
        row = formulas.get(position)
        if row is not None:
            cells = [flat(value if value is not None else formula)
                     for value, formula in itertools.zip_longest(values[:len(row)], row)]
            sheet.lines.append("\t".join(cells).rstrip("\t"))


def extract_xlsx(path):
    check_archive(path)
    book = open_workbook(path)
    try:
        sources = book.worksheets
        sheets = [Sheet(flat(source.title)) for source in sources]
        for source, sheet in zip(sources, sheets):
            count_sheet(book, source, sheet)
        total_rows = sum(sheet.rows for sheet in sheets)
        total_cells = sum(sheet.cells for sheet in sheets)
        partial = total_cells > MAX_CELLS or len(sheets) > MAX_SHEETS
        for source, sheet in list(zip(sources, sheets))[:MAX_SHEETS]:
            if sheet.rows:
                read_lines(book, source, sheet, SAMPLE_ROWS if total_cells > MAX_CELLS else sheet.rows)
    finally:
        book.close()
    summary = f"工作表：{len(sheets)}；数据行：{total_rows}；单元格：{total_cells}"
    if not partial:
        sections = ["\n".join([f"## {sheet.title}", *sheet.lines]) for sheet in sheets]
        text = "\n\n".join([f"# XLSX 文件摘要\n{summary}", *sections])
        partial = size(text) > MAX_TEXT_BYTES
    if partial:
        text = sample_text(summary, sheets)
    return {
        "detected_type": "xlsx",
        "text": text if total_cells else "",
        "sheet_count": len(sheets),
        "row_count": total_rows,
    }


def cut_row(line, max_bytes):
    """The first whole cells of a row; part of a number would read as another number."""
    if size(line) <= max_bytes:
        return line
    head = cut(line, max_bytes - 3)
    return head[:head.rfind("\t")] if "\t" in head else f"{head}…"


def sample_text(summary, sheets):
    """The head of every sheet within an equal share of the limit; sheets past MAX_SHEETS are only listed."""
    parts = [f"# XLSX 文件摘要（{PARTIAL_MARK}）\n完整数据请读取原始文件。\n{summary}"]
    left = MAX_TEXT_BYTES - size(parts[0])
    others = [f"- {cut(sheet.title, 200)}（{sheet.rows} 行 × {sheet.columns} 列）" for sheet in sheets[MAX_SHEETS:]]
    listing = cut("\n".join(["## 其余工作表（未展示内容）", *others]), left // 4) if others else ""
    left -= size(listing) + 2
    shown = sheets[:MAX_SHEETS]
    for index, sheet in enumerate(shown):
        # What a small sheet leaves over goes to the sheets after it.
        share = left // (len(shown) - index)
        # A very wide row may not push out the rows that make up the minimum.
        row_limit = max((share - 400) // (MIN_SAMPLE_ROWS + 2), 0)
        taken = []
        used = 0
        columns = sheet.columns
        for whole in sheet.lines[:SAMPLE_ROWS]:
            line = cut_row(whole, row_limit)
            if used + size(line) + 1 > share - 400:
                break
            taken.append(line)
            used += size(line) + 1
            if line != whole:
                columns = min(columns, line.count("\t") + 1)
        note = f"，以下为前 {len(taken)} 行" if len(taken) < sheet.rows else ""
        if columns < sheet.columns:
            note += f"，较长的行只显示前几列（至少 {columns} 列）"
        section = "\n".join([f"## {cut(sheet.title, 200)}（{sheet.rows} 行 × {sheet.columns} 列{note}）", *taken])
        parts.append(section)
        left -= size(section) + 2
    if listing:
        parts.append(listing)
    return cut("\n\n".join(parts), MAX_TEXT_BYTES)


# ---- PPTX ----


def shape_lines(shapes):
    from pptx.enum.shapes import MSO_SHAPE_TYPE

    for shape in shapes:
        if shape.shape_type == MSO_SHAPE_TYPE.GROUP:
            yield from shape_lines(shape.shapes)
            continue
        if shape.has_text_frame:
            for paragraph in shape.text_frame.paragraphs:
                text = flat("".join(run.text for run in paragraph.runs))
                if text:
                    yield text
        if getattr(shape, "has_table", False) and shape.has_table:
            for row in shape.table.rows:
                yield "\t".join(flat(cell.text) for cell in row.cells)


def extract_pptx(path):
    import pptx

    check_archive(path)
    deck = pptx.Presentation(path)
    total = len(deck.slides)
    sections = []
    for number, slide in enumerate(itertools.islice(deck.slides, MAX_SLIDES), start=1):
        lines = [f"## 第 {number} 页", *shape_lines(slide.shapes)]
        if slide.has_notes_slide:
            notes = flat(slide.notes_slide.notes_text_frame.text if slide.notes_slide.notes_text_frame else "")
            if notes:
                lines.append(f"备注：{notes}")
        sections.append("\n".join(lines))
    text = "\n\n".join([f"# PPTX 文件摘要\n幻灯片：{total}", *sections])
    return {"detected_type": "pptx", "text": limited(text, total > MAX_SLIDES), "page_count": total}


# ---- PDF ----


def tool(arguments, seconds):
    """Runs a poppler tool and returns (exit code, the first MAX_TOOL_OUTPUT_BYTES of its output)."""
    process = subprocess.Popen(arguments, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    expired = threading.Event()

    def stop():
        expired.set()
        process.kill()

    timer = threading.Timer(seconds, stop)
    timer.start()
    try:
        output = process.stdout.read(MAX_TOOL_OUTPUT_BYTES)
        full = len(output) == MAX_TOOL_OUTPUT_BYTES
        if full:
            process.kill()
        code = process.wait()
    finally:
        timer.cancel()
        process.kill()
        process.stdout.close()
    if expired.is_set():
        raise Unusable("TOO_COMPLEX")
    if full:
        return 0, output
    # Killed by the kernel: the container ran out of memory. Not the same as a damaged file.
    if code < 0:
        raise Unusable("TOO_COMPLEX")
    return code, output


def image_pages(path):
    code, output = tool(["pdfimages", "-list", "-l", str(MAX_PDF_PAGES), path], 15)
    if code != 0:
        return 0
    return len({line.split()[0] for line in output.splitlines()[2:] if line.split() and line.split()[0].isdigit()})


def fonts(path):
    """Font lines of the file: (any font, any font that may name glyphs only by an internal number)."""
    code, output = tool(["pdffonts", "-l", str(MAX_PDF_PAGES), path], 15)
    lines = output.decode("utf-8", errors="replace").splitlines()[2:] if code == 0 else []
    # Columns end with: encoding, embedded, subset, has a Unicode map, object number and generation.
    return bool(lines), any(re.search(r"Identity-[HV]\s+(yes|no)\s+(yes|no)\s+no\s", line) for line in lines)


def common_character(character):
    """In everyday Chinese or Western text. Glyph numbers read as characters mostly fall outside."""
    for encoding in ("gb2312", "big5"):
        try:
            character.encode(encoding)
            return True
        except UnicodeEncodeError:
            pass
    return False


def unreadable_character(character):
    return character == "\ufffd" or (unicodedata.category(character) in ("Cc", "Cn", "Co", "Cs"))


def extract_pdf(path):
    code, info = tool(["pdfinfo", path], 15)
    pages = re.search(rb"^Pages:\s+(\d+)", info, re.MULTILINE)
    if code != 0 or not pages:
        raise Unusable("PDF_UNREADABLE")
    page_count = int(pages.group(1))
    code, output = tool(["pdftotext", "-enc", "UTF-8", "-l", str(MAX_PDF_PAGES), path, "-"], FILE_SECONDS)
    if code != 0:
        raise Unusable("PDF_UNREADABLE")
    text = output.decode("utf-8", errors="ignore")
    characters = [character for character in text if not character.isspace()]
    read_pages = max(min(page_count, MAX_PDF_PAGES), 1)
    if len(characters) < SCANNED_MAX_CHARACTERS_PER_PAGE * read_pages and image_pages(path) * 2 > read_pages:
        raise Unusable("PDF_SCANNED")
    if not characters:
        # Text drawn with a font that names no characters comes out empty.
        raise Unusable("PDF_TEXT_UNDECODABLE" if fonts(path)[0] else "PDF_SCANNED")
    allowed = len(characters) * UNDECODABLE_RATIO
    if sum(map(unreadable_character, characters)) > allowed:
        raise Unusable("PDF_TEXT_UNDECODABLE")
    # Without a Unicode map pdftotext may print glyph numbers as characters: wrong, but printable. The
    # font check keeps documents in other scripts, which are just as uncommon by this measure.
    if sum(not common_character(character) for character in characters) > allowed and fonts(path)[1]:
        raise Unusable("PDF_TEXT_UNDECODABLE")
    partial = page_count > MAX_PDF_PAGES or len(output) == MAX_TOOL_OUTPUT_BYTES
    return {"detected_type": "pdf", "text": limited(text.replace("\f", "\n\n"), partial), "page_count": page_count}


def recognize(engine, image):
    """Text lines of one page as (confidence, text, corners)."""
    result = engine(image)
    if result.boxes is None or not result.txts:
        return []
    return [(float(score), text.strip(), box) for score, text, box in zip(result.scores, result.txts, result.boxes) if text.strip()]


def character_count(lines):
    return sum(len(text) for _, text, _ in lines)


def confidence(lines):
    """Average over characters, so that specks read as a letter hardly count."""
    return sum(score * len(text) for score, text, _ in lines) / character_count(lines) if lines else 0.0


def weight(lines):
    """How much was read well. Upside down, a few digits may read as others with full confidence, but most text is lost."""
    return sum(max(score - 0.6, 0) * len(text) for score, text, _ in lines)


def sideways(lines):
    tall = sum(len(text) for _, text, box in lines if len(text) > 1 and math.dist(box[0], box[3]) > math.dist(box[0], box[1]) * 1.5)
    return tall * 2 > sum(len(text) for _, text, _ in lines if len(text) > 1)


def recognize_page(engine, image):
    """Reads a page as it is and, unless that surely was upright, turned: scanners often feed pages upside down or sideways."""
    import numpy

    lines = recognize(engine, image)
    if not lines:
        # Turned text is still found, only read badly: this page is blank or a picture.
        return lines
    on_its_side = sideways(lines)
    if not on_its_side and character_count(lines) >= UPRIGHT_CHARACTERS and confidence(lines) >= UPRIGHT_CONFIDENCE:
        return lines
    # Lines on their side may be read well one by one, but in the wrong order: a turned page wins a close call.
    best, best_weight = lines, weight(lines) * (0.95 if on_its_side else 1)
    for turns in ((1, 3) if on_its_side else (2,)):
        turned = recognize(engine, numpy.ascontiguousarray(numpy.rot90(image, turns)))
        if not sideways(turned) and weight(turned) > best_weight:
            best, best_weight = turned, weight(turned)
    return best


def page_text(lines):
    """Puts recognized pieces back into rows, with tabs between the columns of a table."""
    if not lines:
        return ""
    wide = [box for _, text, box in lines if len(text) > 3 and box[1][0] > box[0][0]]
    # Scans are rarely straight: over the width of a page a small angle moves a row by its own height.
    slope = statistics.median((box[1][1] - box[0][1]) / (box[1][0] - box[0][0]) for box in wide) if wide else 0.0
    pieces = []
    for _, text, box in lines:
        xs, ys = [float(point[0]) for point in box], [float(point[1]) for point in box]
        middle = sum(ys) / 4 - slope * sum(xs) / 4
        pieces.append((middle, min(xs), max(xs), math.dist(box[0], box[3]), text))
    return "\n".join(rows_text(block) for block in reading_blocks(pieces))


def reading_blocks(pieces):
    """Splits a page set in two columns, or two pages scanned side by side, so that each is read from top to bottom."""
    left_edge, right_edge = min(piece[1] for piece in pieces), max(piece[2] for piece in pieces)
    width = right_edge - left_edge
    best = None
    for step in range(35, 66):
        gutter = left_edge + width * step / 100
        crossing = [piece for piece in pieces if piece[1] < gutter < piece[2]]
        if len(crossing) * 10 <= len(pieces) and (best is None or len(crossing) < len(best[1])):
            best = gutter, crossing
    if best is None:
        return [pieces]
    gutter, crossing = best
    sides = [[piece for piece in pieces if piece[2] <= gutter], [piece for piece in pieces if piece[1] >= gutter]]
    # Running text fills its column line after line; the cells of a table do not.
    for side in sides:
        long = [piece for piece in side if len(piece[4]) >= COLUMN_CHARACTERS]
        if len(long) < COLUMN_LINES or len(long) * 2 < len(side):
            return [pieces]
    blocks, top = [], -math.inf
    # Titles across both columns separate what is above them from what is below.
    for bottom, title in [*((piece[0], piece) for piece in sorted(crossing)), (math.inf, None)]:
        blocks += [[piece for piece in side if top < piece[0] <= bottom] for side in sides]
        if title:
            blocks.append([title])
        top = bottom
    return [block for block in blocks if block]


def rows_text(pieces):
    rows = []
    for piece in sorted(pieces):
        # Compared with the first piece of the row, so that a row cannot drift into the next one.
        if rows and piece[0] - rows[-1][0][0] < min(piece[3], rows[-1][0][3]) * 0.5:
            rows[-1].append(piece)
        else:
            rows.append([piece])
    output = []
    for row in rows:
        row.sort(key=lambda piece: piece[1])
        text = row[0][4]
        for before, piece in itertools.pairwise(row):
            text += ("\t" if piece[1] - before[2] > piece[3] * 0.4 else " ") + piece[4]
        output.append(text)
    return "\n".join(output)


def page_image(path, number):
    """One page as a grey picture, or None when it cannot be drawn or is a strip too long to be read as a page."""
    from PIL import Image
    import numpy

    # JPEG: noisy scans as PNG exceed the largest file the container may write.
    code, _ = tool(["pdftoppm", "-f", str(number), "-l", str(number), "-singlefile", "-scale-to", str(PAGE_PIXELS),
                    "-gray", "-jpeg", "-jpegopt", "quality=92", path, "/tmp/page"], 20)
    if code != 0:
        return None
    try:
        with Image.open("/tmp/page.jpg") as picture:
            if max(picture.size) > min(picture.size) * MAX_PAGE_RATIO:
                return None
            grey = numpy.asarray(picture.convert("L"))
    finally:
        os.unlink("/tmp/page.jpg")
    return numpy.repeat(grey[:, :, None], 3, axis=2)


def recognize_pdf(path):
    started = time.monotonic()
    code, info = tool(["pdfinfo", path], 15)
    pages = re.search(rb"^Pages:\s+(\d+)", info, re.MULTILINE)
    if code != 0 or not pages:
        raise Unusable("PDF_UNREADABLE")
    page_count = int(pages.group(1))

    # The inference library prints a warning about unknown CPUs while it loads; stderr is for failures.
    stderr, quiet = os.dup(2), os.open(os.devnull, os.O_WRONLY)
    os.dup2(quiet, 2)
    try:
        import onnxruntime  # noqa: F401 - RapidOCR would load it later, outside this block
        from rapidocr import RapidOCR
    finally:
        os.dup2(stderr, 2)
        os.close(stderr)
        os.close(quiet)

    engine = RapidOCR(params={
        # Judging the direction line by line drops long upright lines without a trace.
        "Global.use_cls": False,
        "Global.log_level": "error",
        # Text is looked for in a smaller picture, which is faster and overlooks fewer lines on nearly empty pages, and read in the full one.
        "Global.max_side_len": PAGE_PIXELS,
        "Det.limit_type": "max",
        "Det.limit_side_len": 1280,
        "EngineConfig.onnxruntime.intra_op_num_threads": RECOGNITION_THREADS,
        "EngineConfig.onnxruntime.inter_op_num_threads": 1,
    })
    texts, usable, slowest = [], 0, 0.0
    try:
        for number in range(1, min(page_count, MAX_RECOGNIZED_PAGES) + 1):
            page_started = time.monotonic()
            if texts and page_started - started + slowest > RECOGNITION_SECONDS:
                break
            try:
                image = page_image(path, number)
                lines = [] if image is None else recognize_page(engine, image)
            except OutOfTime:
                raise
            except Exception as error:  # noqa: BLE001 - one page that cannot be read does not cost the others
                print(f"page {number}: {type(error).__name__}", file=sys.stderr)
                lines = []
            if lines and confidence(lines) >= USABLE_CONFIDENCE:
                usable += 1
                texts.append(f"## 第 {number} 页\n{page_text(lines)}")
            else:
                # Said rather than left out: a page that is missing without notice reads as if it did not exist.
                texts.append(f"## 第 {number} 页\n（没有识别出可用的文字）")
            slowest = max(slowest, time.monotonic() - page_started)
    except OutOfTime:
        # The pages read so far are worth more than none.
        if not usable:
            raise
    read = len(texts)
    if not usable:
        raise Unusable("PDF_SCANNED")
    partial = f"；{PARTIAL_MARK}：共 {page_count} 页，只识别了前 {read} 页" if read < page_count else ""
    text = "\n\n".join(texts)
    room = MAX_TEXT_BYTES - 1024
    if size(text) > room:
        text = cut(text, room)
        partial = f"；{PARTIAL_MARK}：共 {page_count} 页，文字较多，以下为开头部分"
    return {"detected_type": "pdf", "text": f"（{RECOGNIZED_MARK}，可能有错漏{partial}。）\n\n{text}", "page_count": page_count}


EXTRACTORS = {".docx": extract_docx, ".xlsx": extract_xlsx, ".pptx": extract_pptx, ".pdf": extract_pdf}


def write(path, content):
    with open(path, "w", encoding="utf-8", errors="replace") as file:
        file.write(content)


def write_meta(index, meta):
    # Renamed into place, so that a container stopped at any moment leaves only complete results.
    write(f"/output/{index}.json.tmp", json.dumps(meta))
    os.rename(f"/output/{index}.json.tmp", f"/output/{index}.json")


def out_of_time(_signal, _frame):
    raise OutOfTime("TOO_COMPLEX")


def main(names):
    write("/output/started", "")
    extractors = EXTRACTORS
    if names[:1] == ["--recognize"]:
        names, extractors = names[1:], {".pdf": recognize_pdf}
    # Libraries warn about harmless oddities of a file; stderr is for failures.
    warnings.simplefilter("ignore")
    signal.signal(signal.SIGALRM, out_of_time)
    for index, name in enumerate(names):
        try:
            extractor = extractors.get(os.path.splitext(name)[1].lower())
            if extractor is None:
                raise Unusable("FILE_TYPE_UNSUPPORTED")
            signal.alarm(FILE_SECONDS)
            try:
                result = extractor(os.path.join("/input", os.path.basename(name)))
            finally:
                signal.alarm(0)
            text = result.pop("text")
            if not text.strip():
                raise Unusable("NO_EXTRACTABLE_TEXT")
            write(f"/output/{index}.txt", text)
            meta = {"ok": True, **result}
        except Unusable as unusable:
            meta = {"ok": False, "code": unusable.code}
        except (MemoryError, RecursionError):
            meta = {"ok": False, "code": "TOO_COMPLEX"}
        except Exception as error:  # noqa: BLE001 - any parser failure only means "no text" for this file
            # The class name only: messages may quote the file. The service logs it, never shows it.
            print(f"{index}: {type(error).__name__}", file=sys.stderr)
            meta = {"ok": False, "code": "FILE_UNREADABLE"}
        write_meta(index, meta)


if __name__ == "__main__":
    main(sys.argv[1:])
