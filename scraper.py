"""
BSW Kota Bogor CCTV Scraper
Scrapes live HLS streams and metadata from https://bsw.kotabogor.go.id/cctv
"""

import argparse
import csv
import html
import json
import os
import re
import ssl
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from html.parser import HTMLParser

MAX_WORKERS = 14
MAIN_URL = "https://bsw.kotabogor.go.id/cctv"

HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36"
    ),
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "id,en-US;q=0.9,en;q=0.8",
}


def build_ssl_context(insecure=False):
    """Create SSL context; certificate verification is enabled by default."""
    ctx = ssl.create_default_context()
    if insecure:
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE
    return ctx


class CatalogParser(HTMLParser):
    """Extracts CCTV card entries (icon, detail_url, id, raw_name) from the catalog page."""

    DETAIL_RE = re.compile(r"^(?:https?://bsw\.kotabogor\.go\.id)?/cctv/(\d+)/detail/?$")

    def __init__(self):
        super().__init__()
        self.items = []
        self._div_stack = []
        self._in_link = False
        self._current_href = ""
        self._link_text_parts = []

    def handle_starttag(self, tag, attrs):
        attr_map = dict(attrs)
        if tag == "div":
            self._div_stack.append({"icon": "", "has_link": False})
        elif tag == "img":
            src = html.unescape((attr_map.get("src") or "").strip())
            if src and self._div_stack and not self._div_stack[-1]["icon"]:
                self._div_stack[-1]["icon"] = src
        elif tag == "a":
            href = html.unescape((attr_map.get("href") or "").strip())
            if self.DETAIL_RE.match(href):
                self._in_link = True
                self._current_href = href
                self._link_text_parts = []

    def handle_data(self, data):
        if self._in_link:
            self._link_text_parts.append(data)

    def handle_endtag(self, tag):
        if tag == "a" and self._in_link:
            match = self.DETAIL_RE.match(self._current_href)
            raw_name = html.unescape("".join(self._link_text_parts)).strip()
            if match and raw_name:
                cid = int(match.group(1))
                detail_url = (
                    self._current_href
                    if self._current_href.startswith("http")
                    else f"https://bsw.kotabogor.go.id/cctv/{cid}/detail"
                )
                icon = ""
                for frame in reversed(self._div_stack):
                    if frame["icon"]:
                        icon = frame["icon"]
                        break
                if self._div_stack:
                    self._div_stack[-1]["has_link"] = True
                self.items.append(
                    {
                        "id": cid,
                        "raw_name": raw_name,
                        "name": clean_title(raw_name),
                        "detail_url": detail_url,
                        "icon": icon,
                    }
                )
            self._in_link = False
            self._current_href = ""
            self._link_text_parts = []
        elif tag == "div" and self._div_stack:
            closed = self._div_stack.pop()
            if self._div_stack:
                if closed["has_link"]:
                    self._div_stack[-1]["has_link"] = True
                elif closed["icon"] and not self._div_stack[-1]["icon"]:
                    self._div_stack[-1]["icon"] = closed["icon"]


class DetailParser(HTMLParser):
    """Extracts stream <source src> and <h2> title from a camera detail page."""

    def __init__(self):
        super().__init__()
        self.sources = []
        self.h2_titles = []
        self._in_h2 = False
        self._h2_parts = []

    def handle_starttag(self, tag, attrs):
        attr_map = dict(attrs)
        if tag == "source":
            src = html.unescape((attr_map.get("src") or "").strip())
            if src:
                self.sources.append(src)
        elif tag == "h2":
            self._in_h2 = True
            self._h2_parts = []

    def handle_data(self, data):
        if self._in_h2:
            self._h2_parts.append(data)

    def handle_endtag(self, tag):
        if tag == "h2" and self._in_h2:
            text = html.unescape("".join(self._h2_parts)).strip()
            if text:
                self.h2_titles.append(text)
            self._in_h2 = False
            self._h2_parts = []


def fetch_url(url, ssl_ctx, timeout=12):
    req = urllib.request.Request(url, headers=HEADERS)
    with urllib.request.urlopen(req, context=ssl_ctx, timeout=timeout) as resp:
        return resp.read().decode("utf-8", errors="ignore")


def check_stream_active(m3u8_url, ssl_ctx, timeout=6):
    """Pings the m3u8 playlist to see if it is online."""
    if not m3u8_url:
        return False
    try:
        req = urllib.request.Request(m3u8_url, headers=HEADERS)
        with urllib.request.urlopen(req, context=ssl_ctx, timeout=timeout) as resp:
            content = resp.read(512).decode("utf-8", errors="ignore")
            return resp.status == 200 and "#EXTM3U" in content
    except Exception:
        return False


def clean_title(title):
    if not title:
        return "CCTV Kota Bogor"
    t = html.unescape(title)
    t = re.sub(r"<[^>]+>", "", t).strip()
    t = re.sub(r"\s*Kota\s+Bogor\s*$", "", t, flags=re.IGNORECASE).strip()
    t = re.sub(r"^CCTV\s*[-–:]*\s*", "", t, flags=re.IGNORECASE).strip()
    t = re.sub(r"\s+", " ", t).strip()
    return t or "CCTV Kota Bogor"


def _normalize_match_text(text):
    normalized = re.sub(r"[^A-Z0-9]+", " ", text.upper()).strip()
    return f" {normalized} "


CATEGORY_RULES = [
    (
        "Jalur Tol & Ciawi",
        ["TOL", "BORR", "JAGORAWI", "CIAWI"],
    ),
    (
        "Bogor Selatan",
        [
            "EMPANG",
            "BATUTULIS",
            "BATU TULIS",
            "BONDONGAN",
            "CIPAKU",
            "PAMOYANAN",
            "MULYAHARJA",
            "PAHLAWAN",
            "DREDED",
        ],
    ),
    (
        "Bogor Barat",
        [
            "GUNUNG BATU",
            "SEMERU",
            "CILENDEK",
            "BUBULAK",
            "PASIR KUDA",
            "MENTENG",
            "LOJI",
            "DRAMAGA",
            "FALAK",
            "RSUD",
            "SINDANG BARANG",
            "SEMPLAK",
            "TUGU HELI",
            "MANUNGGAL",
        ],
    ),
    (
        "Tanah Sareal",
        [
            "CIBADAK",
            "JL BARU",
            "JALAN BARU",
            "SHOLEH ISKANDAR",
            "YASMIN",
            "KAYU MANIS",
            "KAYUMANIS",
            "KEBON PEDES",
            "BONDES",
            "SUKADAMAI",
            "KEDUNG BADAK",
            "SALABENDA",
            "AIR MANCUR",
            "RE MARTADINATA",
            "TAMAN HEULANG",
            "DADALI",
            "A YANI",
        ],
    ),
    (
        "Bogor Timur",
        [
            "TAJUR",
            "BARANANGSIANG",
            "SUKASARI",
            "KATULAMPA",
            "SINDANGRASA",
            "BOGOR RAYA",
            "KUNTUM",
            "PAJAJARAN TIMUR",
            "PARUNG BANTENG",
            "KOL AHMAD SYAM",
            "EKALOKASARI",
            "TERMINAL",
        ],
    ),
    (
        "Bogor Utara",
        [
            "WARUNG JAMBU",
            "JAMBU DUA",
            "BANGBARUNG",
            "INDRAPRASTA",
            "PANDU RAYA",
            "KEDUNGHALANG",
            "CIBULUH",
            "CILUAR",
            "TALANG",
            "POMAD",
        ],
    ),
    (
        "Bogor Tengah",
        [
            "KUJANG",
            "KAPTEN MUSLIHAT",
            "DJUANDA",
            "JUANDA",
            "PALEDANG",
            "SURYAKENCANA",
            "SURYA KENCANA",
            "SURKEN",
            "GANG AUT",
            "SEMPUR",
            "BALAI KOTA",
            "BALAIKOTA",
            "SUDIRMAN",
            "SAWOJAJAR",
            "PASAR ANYAR",
            "BOGOR TRADE MALL",
            "BTM",
            "DEWI SARTIKA",
            "PAKUAN",
            "ALUN ALUN",
            "PASAR BOGOR",
            "OTISTA",
            "SEKETENG",
            "PEDATI",
            "DENPOM",
            "MA SALMUN",
            "M A SALMUN",
            "MERDEKA",
            "MAWAR",
            "TAMAN KENCANA",
            "TAMAN EKSPRESI",
            "TAMAN PANGRANGO",
            "TAMAN PERANGINAN",
            "KEJAKSAAN",
            "JALAK HARUPAT",
            "LAWANG 9",
        ],
    ),
    (
        "Jl. Pajajaran",
        ["PAJAJARAN", "BALEBINARUM"],
    ),
]


def categorize_location(name, full_title):
    text = _normalize_match_text(f"{name} {full_title}")
    for category, keywords in CATEGORY_RULES:
        if any(f" {kw} " in text for kw in keywords):
            return category
    return "Wilayah Kota Bogor"


def _sanitize_m3u_attr(value):
    return str(value or "").replace('"', "'").replace("\r", " ").replace("\n", " ").strip()


def write_outputs(results, scraped_at=None, online_count=None):
    """Write JSON, JS, CSV, and M3U outputs consistently."""
    total = len(results)
    if online_count is None:
        online_count = sum(1 for r in results if r.get("is_active"))
    if scraped_at is None:
        scraped_at = time.strftime("%Y-%m-%d %H:%M:%S")

    metadata = {
        "source": "BSW Kota Bogor (Bogor Single Window)",
        "source_url": MAIN_URL,
        "scraped_at": scraped_at,
        "total": total,
        "online_count": online_count,
        "cameras": results,
    }

    json_path = "cctv_bogor.json"
    with open(json_path, "w", encoding="utf-8") as f:
        json.dump(metadata, f, indent=2, ensure_ascii=False)
    print(f"[+] Saved JSON catalog to {json_path}")

    js_path = "cctv_bogor.js"
    with open(js_path, "w", encoding="utf-8") as f:
        f.write("/* Auto-generated CCTV Data for BSW Kota Bogor */\n")
        f.write(
            f"window.BOGOR_CCTV_DATA = {json.dumps(metadata, indent=2, ensure_ascii=False)};\n"
        )
    print(f"[+] Saved JavaScript catalog to {js_path}")

    csv_path = "cctv_bogor.csv"
    with open(csv_path, "w", newline="", encoding="utf-8") as f:
        writer = csv.writer(f)
        writer.writerow(
            [
                "ID",
                "Name",
                "Full Title",
                "Category",
                "Status",
                "Is Active",
                "Stream URL (m3u8)",
                "Detail URL",
            ]
        )
        for r in results:
            writer.writerow(
                [
                    r["id"],
                    r["name"],
                    r["full_title"],
                    r["category"],
                    r["status"],
                    r["is_active"],
                    r.get("stream_url", "") or "",
                    r["detail_url"],
                ]
            )
    print(f"[+] Saved CSV catalog to {csv_path}")

    m3u_path = "bogor_cctv.m3u"
    with open(m3u_path, "w", encoding="utf-8", newline="\n") as f:
        f.write('#EXTM3U name="BSW Kota Bogor Live CCTV"\n\n')
        for r in results:
            stream_url = r.get("stream_url")
            if not stream_url:
                continue
            f.write(
                f'#EXTINF:-1 tvg-id="{_sanitize_m3u_attr(r["id"])}" '
                f'tvg-name="{_sanitize_m3u_attr(r["name"])}" '
                f'group-title="{_sanitize_m3u_attr(r["category"])}",'
                f'{_sanitize_m3u_attr(r["full_title"])}\n'
            )
            f.write(f"{stream_url}\n\n")
    print(f"[+] Saved M3U playlist to {m3u_path}")

    return metadata


def parse_catalog_items(raw_html):
    parser = CatalogParser()
    parser.feed(raw_html)
    parser.close()

    # Deduplicate by camera ID while preserving ascending ID order
    unique = {item["id"]: item for item in parser.items}
    return [unique[cid] for cid in sorted(unique)]


def parse_detail_page(detail_html, fallback_name):
    parser = DetailParser()
    parser.feed(detail_html)
    parser.close()

    m3u8_sources = [s for s in parser.sources if ".m3u8" in s.lower()]
    stream_url = m3u8_sources[0] if m3u8_sources else (parser.sources[0] if parser.sources else None)
    full_title = clean_title(parser.h2_titles[0]) if parser.h2_titles else fallback_name
    return stream_url, full_title


def scrape_cctv_catalog(insecure=False, workers=MAX_WORKERS):
    ssl_ctx = build_ssl_context(insecure=insecure)
    print("=" * 60)
    print("BSW KOTA BOGOR - CCTV LIVE SCRAPER")
    if insecure:
        print("[!] WARNING: SSL certificate verification disabled (--insecure)")
    print("=" * 60)

    raw_html = None
    try:
        print(f"[*] Fetching master directory: {MAIN_URL} ...")
        raw_html = fetch_url(MAIN_URL, ssl_ctx=ssl_ctx)
    except Exception as e:
        print(f"[!] Warning: Failed fetching live ({e}), falling back to page.html if available...")
        if os.path.exists("page.html"):
            with open("page.html", encoding="utf-8") as f:
                raw_html = f.read()
        else:
            raise RuntimeError("Could not fetch page and no local page.html found.") from e

    items_to_process = parse_catalog_items(raw_html)
    print(f"[+] Discovered {len(items_to_process)} CCTV items in portal.")
    if not items_to_process:
        raise RuntimeError("Discovered 0 CCTV items in portal; aborting without overwriting existing catalog.")

    results = []
    print(
        f"[*] Extracting streaming endpoints across {len(items_to_process)} feeds "
        f"with {workers} parallel workers..."
    )

    def process_item(item):
        cid = item["id"]
        url = item["detail_url"]
        try:
            detail_html = fetch_url(url, ssl_ctx=ssl_ctx, timeout=12)
            stream_url, full_title = parse_detail_page(detail_html, item["name"])
            is_active = check_stream_active(stream_url, ssl_ctx=ssl_ctx, timeout=5) if stream_url else False
            category = categorize_location(item["name"], full_title)

            return {
                "id": cid,
                "name": item["name"],
                "full_title": full_title,
                "category": category,
                "stream_url": stream_url,
                "detail_url": url,
                "icon": item["icon"],
                "is_active": is_active,
                "status": "online" if is_active else "offline",
                "stream_type": "HLS / m3u8",
            }
        except Exception as e:
            return {
                "id": cid,
                "name": item["name"],
                "full_title": item["name"],
                "category": categorize_location(item["name"], item["name"]),
                "stream_url": None,
                "detail_url": url,
                "icon": item["icon"],
                "is_active": False,
                "status": "error",
                "error": str(e),
                "stream_type": "unknown",
            }

    completed_count = 0
    with ThreadPoolExecutor(max_workers=workers) as executor:
        future_map = {executor.submit(process_item, it): it for it in items_to_process}
        for future in as_completed(future_map):
            res = future.result()
            results.append(res)
            completed_count += 1
            status_symbol = "[ONLINE]" if res.get("is_active") else "[STANDBY]"
            stream_preview = (res.get("stream_url") or "No stream")[:45]
            print(
                f"[{completed_count:02d}/{len(items_to_process)}] "
                f"ID {res['id']:<4} {status_symbol:<9} {res['name'][:30]:<30} -> {stream_preview}"
            )

    results.sort(key=lambda x: x["id"])

    total = len(results)
    online_count = sum(1 for r in results if r.get("is_active"))
    streams_found = sum(1 for r in results if r.get("stream_url"))

    print("=" * 60)
    print("SCRAPING COMPLETE!")
    print(f"Total cameras: {total}")
    print(f"Stream endpoints extracted: {streams_found}/{total}")
    print(f"Live active streams verified: {online_count}/{total}")
    print("=" * 60)

    if streams_found == 0:
        raise RuntimeError("Extracted 0 streaming URLs; aborting without overwriting existing catalog.")

    return write_outputs(results, online_count=online_count)


def recategorize_local(json_path="cctv_bogor.json"):
    """Re-apply clean_title/categorize_location to existing JSON and regenerate all 4 outputs."""
    with open(json_path, encoding="utf-8") as f:
        data = json.load(f)
    cameras = data.get("cameras", [])
    for cam in cameras:
        cam["category"] = categorize_location(cam.get("name", ""), cam.get("full_title", ""))
    cameras.sort(key=lambda x: x["id"])
    return write_outputs(
        cameras,
        scraped_at=data.get("scraped_at"),
        online_count=data.get("online_count"),
    )


def main():
    parser = argparse.ArgumentParser(description="BSW Kota Bogor CCTV Scraper")
    parser.add_argument(
        "--insecure",
        action="store_true",
        help="Disable SSL certificate verification (use only if portal cert fails)",
    )
    parser.add_argument(
        "--workers",
        type=int,
        default=MAX_WORKERS,
        help=f"Parallel worker threads (default: {MAX_WORKERS})",
    )
    parser.add_argument(
        "--recategorize-local",
        action="store_true",
        help="Re-run categorization and regenerate JSON/JS/CSV/M3U from local cctv_bogor.json",
    )
    args = parser.parse_args()

    if args.recategorize_local:
        recategorize_local()
    else:
        scrape_cctv_catalog(insecure=args.insecure, workers=max(1, args.workers))


if __name__ == "__main__":
    main()
