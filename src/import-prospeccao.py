import argparse
import json
from pathlib import Path
import re
import subprocess
from pypdf import PdfReader


def to_row(cells):
    name, niche, audience, contact, phone, links, structure = (
        " ".join(cell) for cell in cells
    )
    emails = re.findall(r"[\w.+-]+@[\w.-]+\.[a-zA-Z]{2,}", contact)
    number = phone if len(re.sub(r"\D", "", phone)) >= 8 else ""
    notes = [
        ("Grupo / nicho", niche),
        ("Estimativa de audiência (YouTube / Spotify)", audience),
        ("Contato comercial / booking", contact if contact not in emails else ""),
        ("Telefone / WhatsApp da planilha", phone if not number else ""),
        ("Estrutura / fonte", structure),
    ]
    return {
        "name": name,
        "email": emails[0] if emails else "",
        "phone": number,
        "links": links,
        "notes": "\n".join(f"{label}: {value}" for label, value in notes if value),
    }


def extract(path):
    rows = {}
    for page in PdfReader(path).pages:
        lines = page.extract_text(extraction_mode="layout").splitlines()
        header = next(line for line in lines if "Artista / Selo" in line and "WhatsApp" in line)
        columns = [
            header.index("Artista / Selo"),
            re.search(r"(?:Tier|Grupo) / Nicho", header).start(),
            header.index("Estimativa"),
            header.index("E-mail"),
            header.index("Telefone"),
            re.search(r"(?:Canal|IG) /", header).start(),
            header.index("Estrutura"),
        ]
        cells = None

        def finish():
            if cells is not None:
                if number in rows:
                    raise ValueError(f"Linha duplicada na extração: {number}")
                rows[number] = to_row(cells)

        for line in lines[lines.index(header) + 1 :]:
            match = re.match(r"^\s*(\d{1,2})\s{2,}\S", line)
            if match:
                finish()
                number, cells = int(match.group(1)), [[] for _ in columns]
            if cells is None:
                continue
            if not line.strip():
                finish()
                cells = None
                continue
            for index, start in enumerate(columns):
                stop = columns[index + 1] if index + 1 < len(columns) else None
                text = line[start:stop].strip()
                if text:
                    cells[index].append(text)
        finish()
    missing = sorted(set(range(1, 51)) - {number for number, row in rows.items() if row["name"]})
    unexpected = sorted(set(rows) - set(range(1, 51)))
    if missing or unexpected:
        raise ValueError(f"Linhas ausentes ou vazias: {missing}; linhas inesperadas: {unexpected}")
    return [rows[number] for number in sorted(rows)]


def main():
    parser = argparse.ArgumentParser(description="Importa as duas planilhas de prospecção em um banco privado.")
    parser.add_argument("--database", type=Path, required=True)
    parser.add_argument("brasil", type=Path)
    parser.add_argument("emergentes", type=Path)
    args = parser.parse_args()
    batches = [(source, extract(path)) for source, path in [
        ("50 Targets Brasil", args.brasil),
        ("50 Targets Emergentes Brasil", args.emergentes),
    ]]
    for source, rows in batches:
        subprocess.run(
            ["node", str(Path(__file__).with_name("import-leads.mjs")), str(args.database)],
            input=json.dumps({"source": source, "rows": rows}),
            text=True,
            check=True,
        )


if __name__ == "__main__":
    main()
