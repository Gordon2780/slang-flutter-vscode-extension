import * as childProcess from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { promisify } from 'util';
import * as vscode from 'vscode';

type AccessorCase = 'key' | 'camel';
const execFile = promisify(childProcess.execFile);
const access = promisify(fs.access);

interface SlangHelperConfig {
  callPrefix: string;
  translationFile: string;
  generatedFile: string;
  slangCommand: string;
  accessorCase: AccessorCase;
  runSlangAfterAdd: boolean;
  autoImportGeneratedFile: boolean;
}

interface TranslationTarget {
  fileUri: vscode.Uri;
  displayPath: string;
}

interface SlangYamlConfig {
  baseLocale?: string;
  inputDirectory?: string;
  inputFilePattern?: string;
  outputFile?: string;
  outputDirectory?: string;
  outputFileName?: string;
}

interface GeneratedImportTarget {
  filePath: string;
  importUri: string;
}

interface SlangCommand {
  command: string;
  args: string[];
  label: string;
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

  if (config.runSlangAfterAdd) {
    const didRunSlang = await runSlang(workspaceFolder);
    if (!didRunSlang) {
      return;
    }
  }

  const replacement = buildAccessor(config.callPrefix, finalKey, selectedText, config.accessorCase);
  await editor.edit((editBuilder) => {
    editBuilder.replace(selection, replacement);
  });

  let importedPath: string | undefined;
  if (config.autoImportGeneratedFile) {
    importedPath = await ensureGeneratedImport(editor, workspaceFolder, config);
  }

  const importMessage = importedPath ? `，已引入 ${importedPath}` : '';
  vscode.window.showInformationMessage(`已添加多语言: ${finalKey} -> ${target.displayPath}${importMessage}`);
}

function getConfig(): SlangHelperConfig {
  const config = vscode.workspace.getConfiguration('slangHelper');
  const accessorCase = config.get<AccessorCase>('accessorCase', 'key');

  return {
    callPrefix: config.get<string>('callPrefix', 'Translations.of(context)').trim() || 'Translations.of(context)',
    translationFile: config.get<string>('translationFile', '').trim(),
    generatedFile: config.get<string>('generatedFile', '').trim(),
    slangCommand: config.get<string>('slangCommand', '').trim(),
    accessorCase: accessorCase === 'camel' ? 'camel' : 'key',
    runSlangAfterAdd: config.get<boolean>('runSlangAfterAdd', true),
    autoImportGeneratedFile: config.get<boolean>('autoImportGeneratedFile', true),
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

async function ensureGeneratedImport(
  editor: vscode.TextEditor,
  workspaceFolder: vscode.WorkspaceFolder,
  config: SlangHelperConfig,
): Promise<string | undefined> {
  if (editor.document.uri.scheme !== 'file' || path.extname(editor.document.uri.fsPath) !== '.dart') {
    return undefined;
  }

  const target = await resolveGeneratedImportTarget(workspaceFolder, config);
  if (!target) {
    vscode.window.showWarningMessage('没有找到 slang 生成文件路径，请配置 slangHelper.generatedFile。');
    return undefined;
  }

  const content = editor.document.getText();
  if (content.includes(`import '${target.importUri}';`) || content.includes(`import "${target.importUri}";`)) {
    return target.importUri;
  }

  const insertPosition = findImportInsertPosition(editor.document);
  const importLine = `import '${target.importUri}';`;
  const insertText = buildImportInsertText(editor.document, insertPosition, importLine);

  const didEdit = await editor.edit((editBuilder) => {
    editBuilder.insert(insertPosition, insertText);
  });

  return didEdit ? target.importUri : undefined;
}

function findImportInsertPosition(document: vscode.TextDocument): vscode.Position {
  let libraryLine = -1;
  let lastImportOrExportLine = -1;
  let firstPartLine = -1;
  let firstCodeLine = document.lineCount;

  for (let lineIndex = 0; lineIndex < document.lineCount; lineIndex += 1) {
    const text = document.lineAt(lineIndex).text.trim();
    if (!text || text.startsWith('//')) {
      continue;
    }

    if (/^library\s/.test(text)) {
      libraryLine = lineIndex;
      continue;
    }

    if (/^(import|export)\s/.test(text)) {
      lastImportOrExportLine = lineIndex;
      continue;
    }

    if (/^part\s/.test(text)) {
      firstPartLine = lineIndex;
      continue;
    }

    firstCodeLine = lineIndex;
    break;
  }

  if (lastImportOrExportLine >= 0) {
    const line = document.lineAt(lastImportOrExportLine);
    return new vscode.Position(lastImportOrExportLine, line.text.length);
  }

  if (libraryLine >= 0) {
    const line = document.lineAt(libraryLine);
    return new vscode.Position(libraryLine, line.text.length);
  }

  if (firstPartLine >= 0) {
    return new vscode.Position(firstPartLine, 0);
  }

  return new vscode.Position(firstCodeLine === document.lineCount ? 0 : firstCodeLine, 0);
}

function buildImportInsertText(
  document: vscode.TextDocument,
  insertPosition: vscode.Position,
  importLine: string,
): string {
  const line = document.lineAt(insertPosition.line);
  if (insertPosition.character === line.text.length && line.text.trim()) {
    return `\n${importLine}`;
  }

  return insertPosition.line === 0
    ? `${importLine}\n\n`
    : `${importLine}\n`;
}

async function resolveGeneratedImportTarget(
  workspaceFolder: vscode.WorkspaceFolder,
  config: SlangHelperConfig,
): Promise<GeneratedImportTarget | undefined> {
  const packageName = await readPubspecPackageName(workspaceFolder.uri);
  if (!packageName) {
    return undefined;
  }

  if (config.generatedFile) {
    const configuredTarget = buildGeneratedImportTarget(packageName, config.generatedFile);
    if (configuredTarget) {
      return configuredTarget;
    }
  }

  const slangConfig = await readSlangYamlConfig(workspaceFolder.uri);
  const candidates = uniqueStrings([
    ...buildGeneratedPathCandidates(slangConfig),
    'lib/generated/slang.g.dart',
    'lib/generated/translations.g.dart',
    'lib/i18n/strings.g.dart',
    'lib/i18n/translations.g.dart',
    'lib/l10n/translations.g.dart',
  ]);

  for (const candidate of candidates) {
    const target = buildGeneratedImportTarget(packageName, candidate);
    if (target && await fileExists(vscode.Uri.joinPath(workspaceFolder.uri, target.filePath))) {
      return target;
    }
  }

  const fallback = candidates
    .map((candidate) => buildGeneratedImportTarget(packageName, candidate))
    .find((target): target is GeneratedImportTarget => Boolean(target));

  return fallback;
}

function buildGeneratedPathCandidates(config: SlangYamlConfig): string[] {
  const candidates: string[] = [];

  if (config.outputFile) {
    candidates.push(...withLibVariants(config.outputFile));
  }

  if (config.outputDirectory && config.outputFileName) {
    candidates.push(...withLibVariants(path.posix.join(config.outputDirectory, config.outputFileName)));
  }

  return candidates;
}

function withLibVariants(value: string): string[] {
  const normalized = normalizeWorkspacePath(value);
  if (!normalized) {
    return [];
  }

  if (normalized.startsWith('lib/')) {
    return [normalized];
  }

  return [normalized, `lib/${normalized}`];
}

function buildGeneratedImportTarget(packageName: string, filePath: string): GeneratedImportTarget | undefined {
  const normalized = normalizeWorkspacePath(filePath);
  if (!normalized?.startsWith('lib/')) {
    return undefined;
  }

  return {
    filePath: normalized,
    importUri: `package:${packageName}/${normalized.slice('lib/'.length)}`,
  };
}

async function readPubspecPackageName(workspaceUri: vscode.Uri): Promise<string | undefined> {
  const uri = vscode.Uri.joinPath(workspaceUri, 'pubspec.yaml');
  if (!(await fileExists(uri))) {
    return undefined;
  }

  const content = new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
  return readSimpleYamlScalar(content, 'name');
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
    outputFile: readSimpleYamlScalar(content, 'output_file'),
    outputDirectory: readSimpleYamlScalar(content, 'output_directory'),
    outputFileName: readSimpleYamlScalar(content, 'output_file_name'),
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

async function runSlang(workspaceFolder: vscode.WorkspaceFolder): Promise<boolean> {
  const config = getConfig();
  const command = await resolveSlangCommand(workspaceFolder.uri, config);
  if (!command) {
    return false;
  }

  try {
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Slang Helper: 正在运行 ${command.label}`,
        cancellable: false,
      },
      async () => {
        await execFile(command.command, command.args, {
          cwd: workspaceFolder.uri.fsPath,
          maxBuffer: 1024 * 1024 * 8,
        });
      },
    );
    return true;
  } catch (error) {
    vscode.window.showErrorMessage(`运行 dart run slang 失败: ${formatProcessError(error)}`);
    return false;
  }
}

async function resolveSlangCommand(
  workspaceUri: vscode.Uri,
  config: SlangHelperConfig,
): Promise<SlangCommand | undefined> {
  if (config.slangCommand) {
    const customCommand = parseCommandLine(config.slangCommand);
    if (!customCommand) {
      vscode.window.showErrorMessage('slangHelper.slangCommand 配置格式无效，请检查引号是否闭合。');
      return undefined;
    }

    return customCommand;
  }

  if (await isFlutterProject(workspaceUri)) {
    const fvmFlutterUri = vscode.Uri.joinPath(workspaceUri, '.fvm', 'flutter_sdk', 'bin', 'flutter');
    if (await executableFileExists(fvmFlutterUri.fsPath)) {
      return {
        command: fvmFlutterUri.fsPath,
        args: ['pub', 'run', 'slang'],
        label: 'fvm flutter pub run slang',
      };
    }

    return {
      command: 'flutter',
      args: ['pub', 'run', 'slang'],
      label: 'flutter pub run slang',
    };
  }

  return {
    command: 'dart',
    args: ['run', 'slang'],
    label: 'dart run slang',
  };
}

function parseCommandLine(value: string): SlangCommand | undefined {
  const args: string[] = [];
  let current = '';
  let quote: '"' | "'" | undefined;
  let escaping = false;

  for (const char of value.trim()) {
    if (escaping) {
      current += char;
      escaping = false;
      continue;
    }

    if (char === '\\') {
      escaping = true;
      continue;
    }

    if (quote) {
      if (char === quote) {
        quote = undefined;
      } else {
        current += char;
      }
      continue;
    }

    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }

    if (/\s/.test(char)) {
      if (current) {
        args.push(current);
        current = '';
      }
      continue;
    }

    current += char;
  }

  if (escaping) {
    current += '\\';
  }

  if (quote) {
    return undefined;
  }

  if (current) {
    args.push(current);
  }

  const [command, ...commandArgs] = args;
  if (!command) {
    return undefined;
  }

  return {
    command,
    args: commandArgs,
    label: value.trim(),
  };
}

async function isFlutterProject(workspaceUri: vscode.Uri): Promise<boolean> {
  const pubspecUri = vscode.Uri.joinPath(workspaceUri, 'pubspec.yaml');
  if (!(await fileExists(pubspecUri))) {
    return false;
  }

  const content = new TextDecoder().decode(await vscode.workspace.fs.readFile(pubspecUri));
  return /^\s*flutter\s*:\s*$/m.test(content) && /^\s*sdk\s*:\s*flutter\s*$/m.test(content);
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

async function executableFileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function normalizeWorkspacePath(value: string): string | undefined {
  const normalized = value
    .trim()
    .replace(/^['"]|['"]$/g, '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '');

  return normalized || undefined;
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}

function formatProcessError(error: unknown): string {
  if (error && typeof error === 'object') {
    const maybeProcessError = error as { stderr?: string; stdout?: string; message?: string };
    return maybeProcessError.stderr?.trim()
      || maybeProcessError.stdout?.trim()
      || maybeProcessError.message
      || String(error);
  }

  return String(error);
}
