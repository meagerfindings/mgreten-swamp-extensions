# Vault Bible Linker

`@mgreten/vault-bible-linker` verifies Bible citations against an existing local Markdown Bible. It previews Obsidian verse links and reads passages without changing source notes or downloading Bible text.

Requires Python 3.9+ on PATH and a local Bible arranged as `<bibleRoot>/<Book>/<Book> <Chapter>.md`, with verses under headings such as `###### 16`. Book names use English canonical names, including `Psalms` and `Song of Solomon`. This convention follows [Bible Linker by Jakub Kuchejda](https://github.com/kuchejak/obsidian-bible-linker-plugin); see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for credit and the upstream MIT notice.

## Install and configure

```sh
swamp extension pull @mgreten/vault-bible-linker
swamp vault create local_encryption bible-linker
swamp vault put bible-linker VAULT_ROOT
swamp vault put bible-linker BIBLE_ROOT
swamp behavior create @mgreten/vault-bible-linker bible-linker
```

Enter the absolute Obsidian vault root for `VAULT_ROOT` and the absolute Bible folder for `BIBLE_ROOT` when prompted. The Bible folder must be inside that vault. These values are configuration, stored in Swamp Vault so each installation supplies its own paths. The Python helper ships with the extension; no separate script location is needed.

Set the created definition's global arguments:

```yaml
globalArguments:
  vaultRoot: ${{ vault.get("bible-linker", "VAULT_ROOT") }}
  bibleRoot: ${{ vault.get("bible-linker", "BIBLE_ROOT") }}
```

## Methods

```sh
swamp behavior run bible-linker link --input text='Compare John 3:16-18 and Jn 3:17.'
swamp behavior run bible-linker passage --input reference='John 3:16-18'
```

- `link` returns `text`, `linkedCount`, and `errors`. Valid citations become `[[John 3#16|John 3:16-18]]`, preserving the original label. Missing verses and unsupported compound citations remain unchanged and appear in `errors`.
- `passage` returns the normalized `reference`, vault-relative `file`, `link`, numbered `verses`, and blockquote `markdown`. Every requested verse must exist and contain text; a missing chapter or verse fails the method.

Both methods write one `result` resource through Swamp, retained for seven days with up to five versions. That resource can contain private input and Bible quotations. Use a private local datastore and follow your translation's quotation permissions when sharing results. The package contains no Bible text or private notes.

Supported references include full names, common abbreviations, same-chapter ranges using hyphens or en dashes, and single-chapter forms such as `Jude 3`. Chapter-only references, cross-chapter ranges, and verse lists are unsupported. Existing wiki links, common Markdown links, code, YAML frontmatter, comments, and HTML tags are left unchanged. This is a conservative text processor, not a complete Markdown parser. Short chapter links assume unique chapter-note basenames within the vault.

The helper reads only the selected chapter under the configured Bible folder, rejects resolved chapter paths outside the vault or Bible folder, and never writes source notes. It runs with isolated Python imports, without bytecode writes, and a 30-second subprocess timeout. A hostile filesystem changing symlinks during a read is outside this local-user tool's threat model.

## Test

```sh
python3 -B -m unittest discover -s packages/vault-bible-linker -p 'test_*.py'
deno test -A packages/vault-bible-linker/bible_linker_test.ts
```

Tests use synthetic verse text only. The adapter and Python implementation are MIT licensed; Bible translations retain their own licenses and are not distributed here.
