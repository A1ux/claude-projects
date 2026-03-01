#!/usr/bin/env python3
"""
GitHub Wildcard Code Search - Wordlist Generator
Uses Playwright to scrape GitHub's web code search (supports wildcards like appset*jso*).

Install:
    pip install playwright
    playwright install chromium

Usage:
    # Interactive login (opens browser, you log in manually once, session is saved):
    python github_wildcard_search.py -q "appset*jso*" --login

    # After saving session, run headless:
    python github_wildcard_search.py -q "appset*jso*" -o wordlist.txt

    # Pass credentials directly (not recommended, use --login instead):
    python github_wildcard_search.py -q "appset*jso*" -u YOUR_USER -p YOUR_PASS -o wordlist.txt
"""

import argparse
import json
import os
import sys
import time
from pathlib import Path

try:
    from playwright.sync_api import sync_playwright, TimeoutError as PlaywrightTimeout
except ImportError:
    print("[!] Playwright not installed. Run: pip install playwright && playwright install chromium")
    sys.exit(1)


SESSION_FILE = Path("github_session.json")


# ─── Auth ────────────────────────────────────────────────────────────────────

def save_session(context):
    """Save browser cookies/storage to disk for reuse."""
    storage = context.storage_state()
    SESSION_FILE.write_text(json.dumps(storage))
    print(f"[+] Session saved to {SESSION_FILE}")


def login_interactive(playwright):
    """
    Open a visible browser window so the user can log in manually.
    Saves the session after login for future headless runs.
    """
    browser = playwright.chromium.launch(headless=False)
    context = browser.new_context()
    page = context.new_page()

    print("[*] Opening GitHub login page. Please log in (including 2FA if needed).")
    print("[*] After you are fully logged in and see your GitHub dashboard, press ENTER here.")
    page.goto("https://github.com/login")

    input("\n    >>> Press ENTER once you are logged in... ")

    save_session(context)
    browser.close()
    print("[+] Login complete. You can now run the script without --login.\n")


def login_with_credentials(page, username: str, password: str):
    """Programmatic login (may fail if GitHub shows CAPTCHA or 2FA)."""
    page.goto("https://github.com/login")
    page.fill("#login_field", username)
    page.fill("#password", password)
    page.click("[name='commit']")
    page.wait_for_load_state("networkidle")

    if "two-factor" in page.url or page.query_selector("#otp"):
        otp = input("[?] Enter your 2FA code: ").strip()
        page.fill("#otp", otp)
        page.click("[type='submit']")
        page.wait_for_load_state("networkidle")

    if "login" in page.url:
        print("[!] Login failed. Try --login for interactive login instead.")
        sys.exit(1)

    print("[+] Logged in successfully.")


# ─── Scraping ─────────────────────────────────────────────────────────────────

def extract_filenames(page) -> list[str]:
    """
    Extract filenames from the current GitHub code search results page.
    GitHub renders results as items showing: owner/repo · path/to/file.ext
    """
    filenames = []

    # Wait for results to load
    try:
        page.wait_for_selector("[data-testid='results-list'], .code-list, .search-results", timeout=15000)
    except PlaywrightTimeout:
        # Try to detect "sign in" wall
        if "sign in" in page.content().lower() or "login" in page.url:
            print("[!] GitHub is asking you to sign in. Run with --login first.")
            sys.exit(1)
        print("[!] Timeout waiting for results. Page may be empty or layout changed.")
        return []

    # Strategy: find all path-like text nodes that look like file paths
    # GitHub's code search result items show the file path in a link or span
    # We'll grab all links inside result items that contain a '/' (path links)

    # Try multiple selectors since GitHub sometimes changes its DOM
    selectors = [
        # New GitHub search UI (2023+)
        "[data-testid='results-list'] a[href*='/blob/']",
        # Older UI
        ".code-list-item a.text-small",
        ".search-result-item a[href*='blob']",
        # Generic fallback: any link pointing to a blob (file view)
        "a[href*='/blob/']",
    ]

    links = []
    for sel in selectors:
        links = page.query_selector_all(sel)
        if links:
            break

    if not links:
        # Last resort: parse all text that looks like file paths in result items
        print("[!] Could not find result links with known selectors, trying text extraction...")
        texts = page.eval_on_selector_all(
            "li, [class*='result'], [class*='code-list']",
            "els => els.map(e => e.innerText)"
        )
        seen = set()
        for block in texts:
            for line in block.split("\n"):
                line = line.strip().split("#")[0].split("?")[0]  # strip #L anchors and ?params
                if "/" in line and "." in line.split("/")[-1]:
                    filename = line.split("/")[-1].strip()
                    if filename and filename not in seen:
                        seen.add(filename)
                        filenames.append(filename)
        return filenames

    seen = set()
    for link in links:
        href = link.get_attribute("href") or ""
        # href format: /owner/repo/blob/branch/path/to/file.ext#L10
        # Strip line anchor (#L...) first
        href = href.split("#")[0].split("?")[0]
        if "/blob/" in href:
            after_blob = href.split("/blob/", 1)[1]  # "branch/path/to/file.ext"
            # Remove branch, keep path
            path_parts = after_blob.split("/", 1)
            if len(path_parts) == 2:
                file_path = path_parts[1]   # "path/to/file.ext"
                filename = file_path.split("/")[-1].strip()
                if filename and filename not in seen:
                    seen.add(filename)
                    filenames.append(filename)

    return filenames


def scrape_search(query: str, playwright, headless: bool = True,
                  username: str = None, password: str = None) -> list[str]:
    """Main scraping loop — paginate through all result pages."""

    launch_args = {"headless": headless}
    browser = playwright.chromium.launch(**launch_args)

    # Load saved session if available
    context_args = {}
    if SESSION_FILE.exists():
        print(f"[*] Loading saved session from {SESSION_FILE}")
        context_args["storage_state"] = str(SESSION_FILE)

    context = browser.new_context(**context_args)
    page = context.new_page()

    # Login if no session saved and credentials provided
    if not SESSION_FILE.exists():
        if username and password:
            login_with_credentials(page, username, password)
            save_session(context)
        else:
            print("[!] No saved session found. Run with --login first, or provide -u/-p credentials.")
            browser.close()
            sys.exit(1)

    all_filenames = set()
    page_num = 1

    while True:
        url = f"https://github.com/search?q=path%3A{query}&type=code&p={page_num}"
        print(f"[*] Page {page_num}: {url}")
        page.goto(url, wait_until="domcontentloaded")

        # Small delay to let JS render
        time.sleep(2)

        # Check for rate limiting / login wall
        content = page.content()
        if 'href="/login"' in content and page_num == 1:
            print("[!] GitHub is redirecting to login. Your session may have expired.")
            print("    Run with --login to refresh your session.")
            browser.close()
            sys.exit(1)

        if "You have exceeded" in content or "rate limit" in content.lower():
            print("[!] GitHub rate limit hit. Waiting 60 seconds...")
            time.sleep(60)
            continue

        filenames = extract_filenames(page)

        if not filenames:
            print(f"[*] No results on page {page_num}. Done.")
            break

        new_count = len(filenames)
        for f in filenames:
            all_filenames.add(f)

        print(f"    Found {new_count} filenames (unique total: {len(all_filenames)})")

        # Check if there's a "Next" page button
        next_btn = page.query_selector("a[rel='next'], [aria-label='Next Page'], a:text('Next')")
        if not next_btn:
            print("[*] No next page button found. All pages scraped.")
            break

        page_num += 1
        time.sleep(2)  # Be polite

    browser.close()
    return sorted(all_filenames)


# ─── CLI ─────────────────────────────────────────────────────────────────────

def main():
    parser = argparse.ArgumentParser(
        description="Scrape GitHub wildcard code search and build a filename wordlist."
    )
    parser.add_argument("-q", "--query", help='Wildcard path query, e.g. "appset*jso*"')
    parser.add_argument("-o", "--output", default="wordlist.txt", help="Output file (default: wordlist.txt)")
    parser.add_argument("-u", "--username", default=os.environ.get("GITHUB_USER"), help="GitHub username")
    parser.add_argument("-p", "--password", default=os.environ.get("GITHUB_PASS"), help="GitHub password")
    parser.add_argument("--login", action="store_true",
                        help="Open browser for interactive login and save session (run this first)")
    parser.add_argument("--show-browser", action="store_true",
                        help="Run with visible browser window (useful for debugging)")
    args = parser.parse_args()

    with sync_playwright() as playwright:
        # Interactive login mode
        if args.login:
            login_interactive(playwright)
            if not args.query:
                print("[+] Session saved. Now run with -q YOUR_QUERY to search.")
                return

        if not args.query:
            parser.error("Argument -q/--query is required (unless using --login only)")

        headless = not args.show_browser
        filenames = scrape_search(
            query=args.query,
            playwright=playwright,
            headless=headless,
            username=args.username,
            password=args.password,
        )

    if not filenames:
        print("[!] No filenames found.")
        sys.exit(0)

    with open(args.output, "w") as f:
        for name in filenames:
            f.write(name + "\n")

    print(f"\n[+] Saved {len(filenames)} unique filenames to: {args.output}")
    print("\n--- Preview ---")
    for name in filenames[:20]:
        print(f"  {name}")
    if len(filenames) > 20:
        print(f"  ... and {len(filenames) - 20} more")


if __name__ == "__main__":
    main()