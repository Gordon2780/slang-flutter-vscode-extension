# Slang Helper

Slang Helper is a VS Code extension for Flutter projects that use
[`slang`](https://pub.dev/packages/slang). It creates a translation key from
selected text, writes the entry to the base translation JSON file, and replaces
the selection with a generated translation accessor.

## Features

- Select a string and press `Cmd+4` on macOS.
- Or select a string, right click, and choose `添加多语言`.
- Generates snake_case keys:
  - `"Hello {userName}"` -> `hello_user_name`
  - `"hello world"` -> `hello_world`
- Replaces selected text with a slang accessor:
  - `Translations.of(context).hello_world`
  - `context.t.hello_world`
- Writes the new key to the base JSON file detected from `slang.yaml`.
- Can optionally run `dart run slang` after adding a key.

## Settings

```json
{
  "slangHelper.callPrefix": "Translations.of(context)",
  "slangHelper.translationFile": "",
  "slangHelper.accessorCase": "key",
  "slangHelper.runSlangAfterAdd": false
}
```

For a Flutter project with a standard `slang.yaml`, the extension can auto-detect:

```text
assets/translations/en.json
```

because `slang.yaml` contains:

```yaml
base_locale: en
input_directory: assets/translations
input_file_pattern: .json
```

## Development

```bash
npm install
npm run compile
```

Press `F5` in VS Code to launch an Extension Development Host.

## Package

```bash
npm run package
```

This creates a `.vsix` file that can be installed locally or published to the
VS Code Marketplace with `vsce publish`.
