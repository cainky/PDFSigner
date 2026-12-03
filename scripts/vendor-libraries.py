"""Fetch only pinned browser assets, checking archive integrity before writing.

No package install scripts or archive paths are executed or extracted to disk.
Existing different files are never replaced. Run --check for an offline check.
"""
import base64
import hashlib
import io
import json
from pathlib import Path
import sys
import tarfile
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parent.parent / "vendor"
PACKAGES = [
    ("pdfjs-dist", "3.11.174", "TdTZPf1trZ8/UFu5Cx/GXB7GZM30LT+wWUNfsi6Bq8ePLnb+woNKtDymI2mxZYBpMbonNFqKmiz684DIfnd8dA==", {
        "package/build/pdf.min.js": "pdfjs-3.11.174/pdf.min.js",
        "package/build/pdf.worker.min.js": "pdfjs-3.11.174/pdf.worker.min.js",
        "package/LICENSE": "pdfjs-3.11.174/LICENSE",
    }),
    ("pdf-lib", "1.17.1", "V/mpyJAoTsN4cnP31vc0wfNA1+p20evqqnap0KLoRUN0Yk/p3wN52DOEsL4oBFcLdb76hlpKPtzJIgo67j/XLw==", {
        "package/dist/pdf-lib.min.js": "pdf-lib-1.17.1/pdf-lib.min.js",
        "package/LICENSE.md": "pdf-lib-1.17.1/LICENSE.md",
    }),
]


def write_exact(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        with path.open("xb") as output:
            output.write(data)
    except FileExistsError:
        if path.read_bytes() != data:
            raise RuntimeError("Existing vendor file differs; refusing to replace it: " + path.name)


def main():
    if sys.argv[1:] == ["--check"]:
        manifest = json.loads((ROOT / "assets.json").read_text())
        expected = {relative for *_, files in PACKAGES for relative in files.values()}
        actual = {relative for package in manifest for relative in package["files"]}
        assert expected == actual
        for package in manifest:
            for relative, expected_hash in package["files"].items():
                assert relative in expected
                assert hashlib.sha256((ROOT / relative).read_bytes()).hexdigest() == expected_hash
        print("PASS pinned browser asset integrity (5 files)")
        return
    if sys.argv[1:]:
        raise RuntimeError("Use no arguments to vendor, or --check to verify offline")
    manifest = []
    for name, version, integrity, files in PACKAGES:
        url = f"https://registry.npmjs.org/{name}/-/{name}-{version}.tgz"
        with urlopen(url, timeout=30) as response:
            archive = response.read(30 * 1024 * 1024 + 1)
        assert len(archive) <= 30 * 1024 * 1024
        assert base64.b64encode(hashlib.sha512(archive).digest()).decode() == integrity, "Upstream archive integrity mismatch"
        extracted = {}
        with tarfile.open(fileobj=io.BytesIO(archive), mode="r:gz") as package:
            for source, relative in files.items():
                member = package.getmember(source)
                assert member.isfile() and member.size <= 3 * 1024 * 1024
                extracted[relative] = package.extractfile(member).read()
        for relative, data in extracted.items():
            write_exact(ROOT / relative, data)
        manifest.append({"name": name, "version": version, "tarball": url, "integrity": "sha512-" + integrity,
                         "files": {relative: hashlib.sha256(data).hexdigest() for relative, data in extracted.items()}})
    write_exact(ROOT / "assets.json", (json.dumps(manifest, indent=2) + "\n").encode())
    print("Pinned PDF browser assets and licenses stored locally")


if __name__ == "__main__":
    main()
