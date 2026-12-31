# pourlepeuple-mcp

[English](README.md) · **Français**

Un serveur [MCP](https://modelcontextprotocol.io) local qui permet à Claude, Codex et d'autres assistants de travailler sur vos PDF, vos images et des QR codes. Tout se passe sur votre ordinateur : pas de compte, pas d'envoi, pas d'autre programme à installer.

Par les auteurs de [PourLePeuple](https://github.com/TheFraTo/pourlepeuple), des outils de fichiers gratuits et privés.

## Installer

Il faut [Node.js](https://nodejs.org) 22 ou plus récent. Remplacez le chemin par le dossier que l'assistant peut utiliser. Vous pouvez en donner plusieurs.

**Claude Code**

```sh
claude mcp add pourlepeuple -- npx -y pourlepeuple-mcp ~/Documents/fichiers
```

Sous Windows : `claude mcp add pourlepeuple -- cmd /c npx -y pourlepeuple-mcp C:\Users\vous\Documents\fichiers`

**Claude Desktop, Cursor et autres**, dans le fichier de configuration :

```json
{
  "mcpServers": {
    "pourlepeuple": {
      "command": "npx",
      "args": ["-y", "pourlepeuple-mcp", "/Users/vous/Documents/fichiers"]
    }
  }
}
```

**Codex**, dans `~/.codex/config.toml` :

```toml
[mcp_servers.pourlepeuple]
command = "npx"
args = ["-y", "pourlepeuple-mcp", "/Users/vous/Documents/fichiers"]
```

Demandez ensuite, par exemple : *« Fusionne les trois factures de mars et numérote les pages »*, ou *« Fais passer photo.png sous 200 Ko »*.

## Outils

| Outil | Ce qu'il fait |
|---|---|
| `list_files` | Liste les PDF et les images d'un dossier autorisé |
| `pdf_info` | Pages, dimensions, métadonnées, signature, champs de formulaire |
| `pdf_extract_text` | Lit le texte, page par page |
| `pdf_merge` | Réunit plusieurs PDF |
| `pdf_extract_pages` | Garde, réordonne ou supprime des pages |
| `pdf_split` | Coupe un PDF en plusieurs fichiers |
| `pdf_rotate` | Tourne des pages |
| `pdf_add_page_numbers` | Écrit les numéros de page |
| `pdf_watermark` | Écrit un texte transparent en travers des pages |
| `pdf_fill_form` | Remplit un formulaire |
| `pdf_remove_metadata` | Efface l'auteur, les dates, les noms de logiciels et les données XMP |
| `images_to_pdf` | Met des images dans un PDF |
| `image_info` | Format, dimensions, présence de données EXIF |
| `image_convert` | Convertit en JPEG, PNG, WebP ou AVIF, réduit, passe sous un poids maximal |
| `qr_create` | Crée un QR code, en PNG ou en SVG |

## Vos fichiers

- Le serveur ne lit et n'écrit que dans les dossiers que vous lui donnez. Les liens qui mènent ailleurs sont refusés.
- Il ne modifie et ne supprime jamais un fichier : chaque outil en crée un nouveau.
- Il n'utilise jamais le réseau. Mais ce qu'un outil lit, comme le texte d'un PDF, est transmis à votre assistant, donc à l'entreprise qui le fait fonctionner.
- Chaque fichier est traité à part, avec une limite de 2 minutes, de 100 Mo, et de 1,5 Go de mémoire.

## Limites

- Les pages scannées sont des images : leur texte ne peut pas être lu. Celui de certains fichiers chinois, japonais et coréens non plus.
- Les PDF protégés par un mot de passe doivent d'abord être déverrouillés.
- Les numéros de page, les filigranes et les réponses de formulaire n'acceptent que les lettres des langues d'Europe de l'Ouest : Zoé fonctionne, Łukasz non.
- Fusionner, extraire et diviser enlèvent les liens entre les pages, les signets et les champs de formulaire. Les réponses et les liens web restent.

## Contribuer

```sh
npm install
npm test
```

Les tests parlent au vrai serveur, comme le ferait un assistant. Les signalements et les propositions sont les bienvenus.

[MIT](LICENSE)
