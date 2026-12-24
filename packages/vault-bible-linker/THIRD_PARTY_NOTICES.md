# Bible Linker attribution and licenses

The Swamp adapter `@mgreten/vault-bible-linker` bundles an independent Python linker. Its verified-reference methods and Swamp adapter were written after reviewing the Obsidian plugin's behavior. They do not import or copy its compiled JavaScript. This package does not modify the plugin.

Credit: **Bible Linker by Jakub Kuchejda**, https://github.com/kuchejak/obsidian-bible-linker-plugin. Its chapter-note and verse-heading convention informed this integration. The installed plugin is version **1.5.11**, release commit [3c587e4](https://github.com/kuchejak/obsidian-bible-linker-plugin/commit/3c587e4). Safari verification on December 24, 2026 found the same MIT license at [1.5.11](https://raw.githubusercontent.com/kuchejak/obsidian-bible-linker-plugin/1.5.11/LICENSE) and [main](https://raw.githubusercontent.com/kuchejak/obsidian-bible-linker-plugin/main/LICENSE). The upstream notice is retained below for attribution and any future reuse of upstream code. This notice does not relicense unrelated vault files or claim this adapter is an official upstream product.

## Upstream MIT license

MIT License

Copyright (c) 2022 Jakub Kuchejda

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## Bible text is separate

The ESV Bible text remains subject to its own rights and permissions, separate from the plugin's MIT license. The adapter reads the user's existing chapter files and preserves their text and annotations. It does not download Bible text or bundle a Bible with the extension. Automated fixtures contain only synthetic verse text. Sharing the code does not grant permission to distribute ESV files, private study notes, or stored execution outputs.
