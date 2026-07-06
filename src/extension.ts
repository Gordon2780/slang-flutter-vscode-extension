import * as path from 'path';
import * as vscode from 'vscode';

type AccessorCase = 'key' | 'camel';

interface SlangHelperConfig {
  callPrefix: string;
  translationFile: string;
  accessorCase: AccessorCase;
  runSlangAfterAdd: boolean;
}

interface TranslationTarget {
  fileUri: vscode.Uri;
  displayPath: string;
}

interface SlangYamlConfig {
  baseLocale?: string;
  inputDirectory?: string;
  inputFilePattern?: string;
}

export function activate(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.commands.registerCommand('slangHelper.addTranslation', addTranslation),
  );
}

export function deactivate(): void {
  // Nothing to dispose.
}

async function addTranslation(): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    vscode.window.showWarningMessage('请先打开一个 Dart 文件。');
    return;
  }

  const selection = editor.selection;
  if (selection.isEmpty) {
    vscode.window.showWarningMessage('请先选中要提取的字符串。');
    return;
  }

  const rawSelection = editor.document.getText(selection);
  const selectedText = unwrapSelectedString(rawSelection);
  if (!selectedText.trim()) {
    vscode.window.showWarningMessage('选中的字符串为空。');
    return;
  }

  const workspaceFolder = vscode.workspace.getWorkspaceFolder(editor.document.uri)
    ?? vscode.workspace.workspaceFolders?.[0];
  if (!workspaceFolder) {
    vscode.window.showWarningMessage('请先打开 Flutter 项目目录。');
    return;
  }

  const config = getConfig();
  const suggestedKey = createSnakeCaseKey(selectedText);
  if (!suggestedKey) {
    vscode.window.showWarningMessage('无法从选中文本生成有效 key，请选择包含英文单词的字符串。');
    return;
  }

  const userKey = await vscode.window.showInputBox({
    title: '添加多语言',
    prompt: '确认或修改 slang key',
    value: suggestedKey,
    validateInput(value) {
      if (!/^[a-z][a-z0-9_]*$/.test(value)) {
        return 'key 必须以小写字母开头，只能包含小写字母、数字和下划线。';
      }
      return undefined;
    },
  });
  if (!userKey) {
    return;
  }

  const target = await resolveTranslationTarget(workspaceFolder, config);
  if (!target) {
    vscode.window.showErrorMessage('没有找到 slang 翻译 JSON 文件。请配置 slangHelper.translationFile。');
    return;
  }

  const finalKey = await upsertTranslation(target.fileUri, userKey, selectedText);
  if (!finalKey) {
    return;
  }

  const replacement = buildAccessor(config.callPrefix, finalKey, selectedText, config.accessorCase);
  await editor.edit((editBuilder) => {
    editBuilder.replace(selection, replacement);
  });

  if (config.runSlangAfterAdd) {
    await runSlang(workspaceFolder);
  }

  vscode.window.showInformationMessage(`已添加多语言: ${finalKey} -> ${target.displayPath}`);
}

function getConfig(): SlangHelperConfig {
  const config = vscode.workspace.getConfiguration('slangHelper');
  const accessorCase = config.get<AccessorCase>('accessorCase', 'key');

  return {
    callPrefix: config.get<string>('callPrefix', 'Translations.of(context)').trim() || 'Translations.of(context)',
    translationFile: config.get<string>('translationFile', '').trim(),
    accessorCase: accessorCase === 'camel' ? 'camel' : 'key',
    runSlangAfterAdd: config.get<boolean>('runSlangAfterAdd', false),
  };
}

function unwrapSelectedString(value: string): string {
  const trimmed = value.trim();
  const tripleQuote = trimmed.match(/^([rR]?)(['"]{3})([\s\S]*)\2$/);
  if (tripleQuote) {
    return tripleQuote[3];
  }

  const quote = trimmed.match(/^([rR]?)(['"])([\s\S]*)\2$/);
  if (quote) {
    return quote[3];
  }

  return value;
}

function createSnakeCaseKey(value: string): string {
  const words = value
    .replace(/\{([^}]+)\}/g, ' $1 ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .match(/[a-z0-9]+/g);

  if (!words?.length) {
    return '';
  }

  const key = words.join('_').replace(/_+/g, '_').replace(/^_+|_+$/g, '');
  return /^[a-z]/.test(key) ? key : `t_${key}`;
}

function buildAccessor(prefix: string, key: string, selectedText: string, accessorCase: AccessorCase): string {
  const accessor = accessorCase === 'camel' ? snakeToCamel(key) : key;
  const params = extractPlaceholders(selectedText);
  if (params.length === 0) {
    return `${prefix}.${accessor}`;
  }

  const args = params.map((param) => `${param}: ${param}`).join(', ');
  return `${prefix}.${accessor}(${args})`;
}

function snakeToCamel(value: string): string {
  return value.replace(/_([a-z0-9])/g, (_, char: string) => char.toUpperCase());
}

function extractPlaceholders(value: string): string[] {
  const params = new Set<string>();
  const pattern = /\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(value)) !== null) {
    params.add(match[1]);
  }

  return [...params];
}

async function resolveTranslationTarget(
  workspaceFolder: vscode.WorkspaceFolder,
  config: SlangHelperConfig,
): Promise<TranslationTarget | undefined> {
  if (config.translationFile) {
    const configuredUri = vscode.Uri.joinPath(workspaceFolder.uri, config.translationFile);
    return {
      fileUri: configuredUri,
      displayPath: config.translationFile,
    };
  }

  const slangConfig = await readSlangYamlConfig(workspaceFolder.uri);
  const autoDetected = buildTranslationPath(slangConfig);
  const candidates = [
    autoDetected,
    'assets/translations/en.json',
    'lib/i18n/strings.i18n.json',
  ].filter((item): item is string => Boolean(item));

  for (const candidate of candidates) {
    const fileUri = vscode.Uri.joinPath(workspaceFolder.uri, candidate);
    if (await fileExists(fileUri)) {
      return {
        fileUri,
        displayPath: candidate,
      };
    }
  }

  if (autoDetected) {
    return {
      fileUri: vscode.Uri.joinPath(workspaceFolder.uri, autoDetected),
      displayPath: autoDetected,
    };
  }

  return undefined;
}

async function readSlangYamlConfig(workspaceUri: vscode.Uri): Promise<SlangYamlConfig> {
  const uri = vscode.Uri.joinPath(workspaceUri, 'slang.yaml');
  if (!(await fileExists(uri))) {
    return {};
  }

  const content = new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
  return {
    baseLocale: readSimpleYamlScalar(content, 'base_locale'),
    inputDirectory: readSimpleYamlScalar(content, 'input_directory'),
    inputFilePattern: readSimpleYamlScalar(content, 'input_file_pattern'),
  };
}

function readSimpleYamlScalar(content: string, key: string): string | undefined {
  const pattern = new RegExp(`^\\s*${escapeRegExp(key)}\\s*:\\s*['"]?([^'"\\r\\n#]+)['"]?`, 'm');
  const match = content.match(pattern);
  return match?.[1]?.trim();
}

function buildTranslationPath(config: SlangYamlConfig): string | undefined {
  if (!config.baseLocale || !config.inputDirectory) {
    return undefined;
  }

  const pattern = config.inputFilePattern || '.json';
  const fileName = pattern.includes('$locale')
    ? pattern.replace(/\$locale/g, config.baseLocale)
    : `${config.baseLocale}${pattern.startsWith('.') ? pattern : `.${pattern}`}`;

  return path.posix.join(config.inputDirectory, fileName);
}

async function upsertTranslation(
  fileUri: vscode.Uri,
  requestedKey: string,
  value: string,
): Promise<string | undefined> {
  const existing = await readJsonObject(fileUri);
  if (!existing) {
    return undefined;
  }

  let finalKey = requestedKey;
  const currentValue = existing[finalKey];
  if (typeof currentValue === 'string') {
    if (currentValue === value) {
      return finalKey;
    }

    finalKey = createUniqueKey(existing, requestedKey);
    const choice = await vscode.window.showWarningMessage(
      `key "${requestedKey}" 已存在，将使用 "${finalKey}"。`,
      '继续',
      '取消',
    );
    if (choice !== '继续') {
      return undefined;
    }
  } else if (currentValue !== undefined) {
    finalKey = createUniqueKey(existing, requestedKey);
    const choice = await vscode.window.showWarningMessage(
      `key "${requestedKey}" 已存在且不是字符串，将使用 "${finalKey}"。`,
      '继续',
      '取消',
    );
    if (choice !== '继续') {
      return undefined;
    }
  }

  const updated = {
    ...existing,
    [finalKey]: value,
  };
  const json = `${JSON.stringify(updated, null, 2)}\n`;
  await vscode.workspace.fs.writeFile(fileUri, new TextEncoder().encode(json));
  return finalKey;
}

async function readJsonObject(fileUri: vscode.Uri): Promise<Record<string, unknown> | undefined> {
  try {
    if (!(await fileExists(fileUri))) {
      await vscode.workspace.fs.writeFile(fileUri, new TextEncoder().encode('{\n}\n'));
    }

    const content = new TextDecoder().decode(await vscode.workspace.fs.readFile(fileUri));
    const parsed = JSON.parse(content) as unknown;
    if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') {
      vscode.window.showErrorMessage(`翻译文件不是 JSON 对象: ${fileUri.fsPath}`);
      return undefined;
    }

    return parsed as Record<string, unknown>;
  } catch (error) {
    vscode.window.showErrorMessage(`读取翻译文件失败: ${String(error)}`);
    return undefined;
  }
}

function createUniqueKey(existing: Record<string, unknown>, baseKey: string): string {
  let index = 2;
  let key = `${baseKey}_${index}`;
  while (Object.prototype.hasOwnProperty.call(existing, key)) {
    index += 1;
    key = `${baseKey}_${index}`;
  }
  return key;
}

async function runSlang(workspaceFolder: vscode.WorkspaceFolder): Promise<void> {
  const terminal = vscode.window.createTerminal({
    name: 'Slang Helper',
    cwd: workspaceFolder.uri.fsPath,
  });
  terminal.show(true);
  terminal.sendText('dart run slang');
}

async function fileExists(uri: vscode.Uri): Promise<boolean> {
  try {
    await vscode.workspace.fs.stat(uri);
    return true;
  } catch {
    return false;
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
