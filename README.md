# pourlepeuple-mcp

**English** · [Français](README.fr.md)

A local [MCP](https://modelcontextprotocol.io) server that lets Claude, Codex and other assistants work on your PDF files, images and QR codes. Everything runs on your computer: no account, no upload, no other program to install.

From the makers of [PourLePeuple](https://github.com/TheFraTo/pourlepeuple), free and private file tools.

## Install

You need [Node.js](https://nodejs.org) 22 or later. Replace the path with the folder the assistant may use. You can give several.

**Claude Code**

```sh
claude mcp add pourlepeuple -- npx -y pourlepeuple-mcp ~/Documents/files
```

On Windows: `claude mcp add pourlepeuple -- cmd /c npx -y pourlepeuple-mcp C:\Users\you\Documents\files`

**Claude Desktop, Cursor and others**, in the configuration file:

```json
{
  "mcpServers": {
    "pourlepeuple": {
      "command": "npx",
      "args": ["-y", "pourlepeuple-mcp", "/Users/you/Documents/files"]
    }
  }
}
```

**Codex**, in `~/.codex/config.toml`:

```toml
[mcp_servers.pourlepeuple]
command = "npx"
args = ["-y", "pourlepeuple-mcp", "/Users/you/Documents/files"]
```

Then ask, for example: *"Merge the three invoices of March and number the pages"*, or *"Make photo.png lighter than 200 KB"*.

## Tools

| Tool | What it does |
|---|---|
| `list_files` | Lists the PDF files and images of an allowed folder |
| `pdf_info` | Pages, size, metadata, signature, form fields |
| `pdf_extract_text` | Reads the text, page by page |
| `pdf_merge` | Joins several PDF files |
| `pdf_extract_pages` | Keeps, reorders or deletes pages |
| `pdf_split` | Cuts a PDF into several files |
| `pdf_rotate` | Turns pages |
| `pdf_add_page_numbers` | Writes page numbers |
| `pdf_watermark` | Writes a see-through text across the pages |
| `pdf_fill_form` | Fills in a form |
| `pdf_remove_metadata` | Erases author, dates, software names, XMP data |
| `images_to_pdf` | Puts images in a PDF |
| `image_info` | Format, size, presence of EXIF data |
| `image_convert` | Converts to JPEG, PNG, WebP or AVIF, resizes, gets under a maximum weight |
| `qr_create` | Makes a QR code, as PNG or SVG |

## Your files

- The server reads and writes only in the folders you give it. Links that lead outside are refused.
- It never changes or deletes a file: each tool creates a new one.
- It never uses the network. But what a tool reads, such as the text of a PDF, is sent to your assistant, and so to the company that runs it.
- Each file is processed aside, with a limit of 2 minutes, 100 MB, and 1.5 GB of memory.

## Limits

- Scanned pages are images: their text cannot be read. Neither can some Chinese, Japanese and Korean files.
- PDF files protected by a password must be unlocked first.
- Page numbers, watermarks and form answers accept the letters of Western European languages only: Zoé works, Łukasz does not.
- Merging, extracting and splitting remove links between pages, bookmarks and form fields. Answers and web links stay.

## Contribute

```sh
npm install
npm test
```

The tests talk to the real server, as an assistant would. Bug reports and pull requests are welcome.

[MIT](LICENSE)
