import path from 'path';
import * as vscode from 'vscode';
import * as fs from 'fs/promises';
import * as fsSync from 'fs';
import { spawn, exec } from 'child_process';
import { promisify } from 'util';

const execAsync = promisify(exec);

interface CupTestEntry {
	name: string;
	group: string;
	file: string;
	line: number;
}

const testItemCache = new Map<string, vscode.TestItem>();

export function activate(context: vscode.ExtensionContext) {
	const workspaceFolder = getWorkspaceFolder();
	if (!workspaceFolder) { return; }

	const buildC = path.join(workspaceFolder, 'build.c');
	const exeName = process.platform === 'win32' ? 'cup.exe' : 'cup';
	const exePath = path.join(workspaceFolder, exeName);

	try {
		fsSync.accessSync(buildC);
		fsSync.accessSync(exePath);
	} catch {
		return;
	}

	const controller = vscode.tests.createTestController('cup-for-vscode-test-provider', 'Cup for VS Code Tests');
	context.subscriptions.push(controller);

	const entryManager = new CupDebugEntrypointManager(context);

	context.subscriptions.push(entryManager.onDidChangeEntries(async () => {
		await reloadTestsFromExecutable(controller, entryManager);
	}));

	controller.refreshHandler = async () => {
		await entryManager.forceUpdate();
	};

	const runProfile = controller.createRunProfile(
		'Run Cup for VS Code Tests',
		vscode.TestRunProfileKind.Run,
		(request, token) => runTests(controller, entryManager, request, token, false)
	);
	context.subscriptions.push(runProfile);

	const debugProfile = controller.createRunProfile(
		'Debug Cup for VS Code Tests',
		vscode.TestRunProfileKind.Debug,
		(request, token) => runTests(controller, entryManager, request, token, true),
		true
	);
	context.subscriptions.push(debugProfile);

	context.subscriptions.push(vscode.debug.registerDebugConfigurationProvider(
		'cup',
		new CupDebugConfigurationProvider(),
		vscode.DebugConfigurationProviderTriggerKind.Dynamic
	));

	context.subscriptions.push(vscode.commands.registerCommand('cup.debug.selectEntry', async () => {
		const entries = entryManager.getRawEntries();
		if (entries.length === 0) {
			vscode.window.showInformationMessage("No Cup entrypoints found. Please build the project.");
			return;
		}

		const LAST_ENTRY_KEY = 'cup.debug.lastSelectedEntry';
		const lastSelectedPath = context.workspaceState.get<string>(LAST_ENTRY_KEY);

		const items = entries.map(entry => ({ label: entry.name, entry: entry }));
		items.sort((a, b) => a.label === lastSelectedPath ? -1 : (b.label === lastSelectedPath ? 1 : 0));

		const selected = await vscode.window.showQuickPick(items, { placeHolder: 'Select a Cup debug entry to run' });
		if (selected) {
			await context.workspaceState.update(LAST_ENTRY_KEY, selected.label);

			const config: vscode.DebugConfiguration = JSON.parse(JSON.stringify(selected.entry));
			config.cupRequestedDebugger = config.type;
			config.type = "cup";

			await vscode.debug.startDebugging(vscode.workspace.workspaceFolders?.[0], config);
		}
	}));
}

async function reloadTestsFromExecutable(controller: vscode.TestController, manager: CupDebugEntrypointManager) {
	const testExes = manager.getTestExecutables();
	const workspaceFolder = getWorkspaceFolder();
	if (!workspaceFolder) return;

	const newMapping = new Map<string, string>();
	const newTestData = new Map<string, { name: string; file: string; line: number; group: string }>();
	const groups = new Set<string>();

	for (const exePath of testExes) {
		try {
			await fs.access(exePath);
		} catch {
			continue;
		}
		try {
			const { stdout } = await execAsync(`"${exePath}" -print`, { cwd: workspaceFolder });
			const testList: CupTestEntry[] = JSON.parse(stdout);
			for (const t of testList) {
				const normalizedFile = path.normalize(t.file).replace(/\\/g, '/');
				const testId = `${normalizedFile}::${t.name}`;
				if (newMapping.has(testId)) {
					console.warn(`Duplicate test ID "${testId}" from ${exePath} and ${newMapping.get(testId)}`);
				}
				newMapping.set(testId, exePath);
				newTestData.set(testId, { name: t.name, file: t.file, line: t.line, group: t.group });
				if (t.group) groups.add(t.group);
			}
		} catch (e) {
			console.error(`Failed to load tests from ${exePath}:`, e);
		}
	}

	const validIds = new Set([...newTestData.keys(), ...groups]);

	// Remove stale top-level items and group children (incremental, no full clear)
	const staleTop: vscode.TestItem[] = [];
	controller.items.forEach(item => {
		if (!validIds.has(item.id)) {
			staleTop.push(item);
		} else if (item.children.size > 0) {
			const staleChildren: vscode.TestItem[] = [];
			item.children.forEach(child => {
				if (!validIds.has(child.id)) staleChildren.push(child);
			});
			for (const child of staleChildren) item.children.delete(child.id);
		}
	});
	for (const item of staleTop) controller.items.delete(item.id);

	// Create or reuse test items, update in-place
	for (const [testId, data] of newTestData) {
		const uri = vscode.Uri.file(path.resolve(workspaceFolder, data.file));
		const range = new vscode.Range(Math.max(0, data.line - 1), 0, Math.max(0, data.line - 1), 0);

		let item = testItemCache.get(testId);
	if (!item) {
		item = controller.createTestItem(testId, data.name, uri);
		item.range = range;
		testItemCache.set(testId, item);
	} else {
			item.label = data.name;
			item.range = range;
		}

		if (data.group) {
			let groupItem = testItemCache.get(data.group);
			if (!groupItem) {
				groupItem = controller.createTestItem(data.group, data.group);
				groupItem.canResolveChildren = false;
				testItemCache.set(data.group, groupItem);
			}
			if (!controller.items.get(groupItem.id)) {
				controller.items.add(groupItem);
			}
			if (!groupItem.children.get(testId)) {
				groupItem.children.add(item);
			}
		} else if (!controller.items.get(testId)) {
			controller.items.add(item);
		}
	}

	manager.updateTestExeMapping(newMapping);
}

class CupDebugEntrypointManager {
	private rawEntries: vscode.DebugConfiguration[] = [];
	private testExecutables: Set<string> = new Set();
	private programDebuggerMap: Map<string, string> = new Map();
	private testIdToExeMap: Map<string, string> = new Map();

	private watchers: vscode.FileSystemWatcher[] = [];
	private updateTimeout: NodeJS.Timeout | undefined;

	private _onDidChangeEntries = new vscode.EventEmitter<void>();
	public readonly onDidChangeEntries = this._onDidChangeEntries.event;

	constructor(private context: vscode.ExtensionContext) {
		this.initialize().catch(err => console.error('Cup initialization failed:', err));
	}

	private async initialize() {
		const workspaceFolder = getWorkspaceFolder();
		if (!workspaceFolder) return;

		this.setupWatchers(workspaceFolder);
		await this.updateEntries();
	}

	private setupWatchers(workspaceFolder: string) {
		this.watchers.forEach(w => w.dispose());
		this.watchers = [];

		const isWin = process.platform === 'win32';

		const patterns = [
			new vscode.RelativePattern(workspaceFolder, isWin ? 'cup.exe' : 'cup'),
			new vscode.RelativePattern(workspaceFolder, isWin ? 'build/cup.dll' : 'build/cup.so'),
			new vscode.RelativePattern(workspaceFolder, 'build/tests/**/*')
		];

		const update = (uri: vscode.Uri) => {
			const fsPath = uri.fsPath;
			const ext = path.extname(fsPath);

			if (ext === '.o' || ext === '.obj' || ext === '.d' || ext === '.pdb' || ext === '.ilk') {
				return;
			}

			if (this.updateTimeout) clearTimeout(this.updateTimeout);
			this.updateTimeout = setTimeout(() => {
				this.updateEntries();
			}, 300);
		};

		for (const pattern of patterns) {
			const watcher = vscode.workspace.createFileSystemWatcher(pattern);
			watcher.onDidChange(update);
			watcher.onDidCreate(update);
			watcher.onDidDelete(update);
			this.watchers.push(watcher);
			this.context.subscriptions.push(watcher);
		}
	}

	private async updateEntries() {
		const workspaceFolder = getWorkspaceFolder();
		if (!workspaceFolder) return;

		const exeName = process.platform === 'win32' ? 'cup.exe' : 'cup';
		const exePath = path.join(workspaceFolder, exeName);

		let parsed: vscode.DebugConfiguration[];
		try {
			const { stdout } = await execAsync(`"${exePath}" -print_exe_entries`, { cwd: workspaceFolder });
			parsed = JSON.parse(stdout);
			if (!Array.isArray(parsed)) {
				console.error('cup -print_exe_entries did not return an array, keeping old entries');
				return;
			}
		} catch (e) {
			console.error('cup -print_exe_entries failed, keeping old entries:', e);
			return;
		}

		this.rawEntries = parsed;
		this.testExecutables.clear();
		this.programDebuggerMap.clear();

		for (const entry of this.rawEntries) {
			const group = entry.presentation?.group || "";
			const isTest = group.includes('tests');

			let progPath = entry.program;
			if (progPath) {
				progPath = progPath.replace(/\$\{workspaceFolder\}/g, workspaceFolder);
				progPath = path.normalize(progPath);

				this.programDebuggerMap.set(progPath, entry.type);
				if (isTest) this.testExecutables.add(progPath);
			}
		}

		this._onDidChangeEntries.fire();
	}

	public async forceUpdate() {
		await this.updateEntries();
	}

	public updateTestExeMapping(newMap: Map<string, string>) {
		this.testIdToExeMap = newMap;
	}

	public getRawEntries(): vscode.DebugConfiguration[] { return this.rawEntries; }
	public getTestExecutables(): string[] { return Array.from(this.testExecutables); }
	public getRequestedDebuggerForProgram(progPath: string): string | undefined { return this.programDebuggerMap.get(path.normalize(progPath)); }

	public setTestExeMapping(testId: string, exePath: string) { this.testIdToExeMap.set(testId, exePath); }
	public getExeForTest(testId: string): string | undefined { return this.testIdToExeMap.get(testId); }
	public clearTestExeMapping() { this.testIdToExeMap.clear(); }
}

function resolveDebuggerType(requestedDebugger?: string): string | undefined {
	const hasCppTools = !!vscode.extensions.getExtension('ms-vscode.cpptools');
	const hasLldb = !!vscode.extensions.getExtension('vadimcn.vscode-lldb');

	if (requestedDebugger === 'cppdbg' && hasCppTools) return 'cppdbg';
	if (requestedDebugger === 'cppvsdbg' && hasCppTools) return 'cppvsdbg';
	if (requestedDebugger === 'lldb' && hasLldb) return 'lldb';

	if (process.platform === 'win32') {
		if (hasCppTools) return 'cppvsdbg';
		if (hasLldb) return 'lldb';
	} else {
		if (hasLldb) return 'lldb';
		if (hasCppTools) return 'cppdbg';
	}
	return undefined;
}

class CupDebugConfigurationProvider implements vscode.DebugConfigurationProvider {
	async resolveDebugConfiguration(folder: vscode.WorkspaceFolder | undefined, config: vscode.DebugConfiguration): Promise<vscode.DebugConfiguration | undefined> {
		if (config.type === 'cup') {
			const targetDebugger = resolveDebuggerType(config.cupRequestedDebugger);

			if (!targetDebugger) {
				vscode.window.showErrorMessage(
					"No C/C++ debugger extension found! Please install 'C/C++' (ms-vscode.cpptools) or 'CodeLLDB'."
				);
				return undefined;
			}

			config.type = targetDebugger;

			if (targetDebugger === 'cppdbg') {
				config.MIMode = process.platform === 'win32' ? 'gdb' : 'gdb';
				config.externalConsole = false;
			} else if (targetDebugger === 'lldb') {
				config.terminal = 'integrated';
			} else if (targetDebugger === 'cppvsdbg') {
				config.console = 'integratedTerminal';
			}
		}
		return config;
	}
}

async function runTests(
	controller: vscode.TestController,
	manager: CupDebugEntrypointManager,
	request: vscode.TestRunRequest,
	token: vscode.CancellationToken,
	isDebug: boolean
) {
	const run = controller.createTestRun(request, isDebug ? 'Debugging Cup for VS Code Tests' : 'Running Cup for VS Code Tests', true);
	const queue: vscode.TestItem[] = [];

	const workspaceFolder = getWorkspaceFolder();
	if (!workspaceFolder) {
		run.end(); return;
	}

	const buildSuccess = await runBuildTask(workspaceFolder, run, token);
	if (!buildSuccess) {
		run.end(); return;
	}

	if (request.include) {
		request.include.forEach(item => collectTests(item, queue));
	} else {
		controller.items.forEach(item => collectTests(item, queue));
	}

	const concurrency = isDebug ? 1 : 4;
	let debugStarted = false;

	const runOne = async (test: vscode.TestItem) => {
		if (token.isCancellationRequested) return;

		if (isDebug && debugStarted) {
			run.skipped(test);
			return;
		}

		run.started(test);

		try {
			const exePath = manager.getExeForTest(test.id);
			if (!exePath) {
				throw new Error(`Executable path not found in cache for test: ${test.label}. Please try refreshing tests.`);
			}

			const testName = test.label;

			if (isDebug) {
				debugStarted = true;
				const prefDebugger = manager.getRequestedDebuggerForProgram(exePath);
				await runDebugSession(run, test, exePath, testName, prefDebugger);
			} else {
				const result = await spawnStreamAsync(exePath, [testName], workspaceFolder, run, token);
				if (result.exitCode !== 0) {
					const msg = new vscode.TestMessage(result.output || `Test exited with code ${result.exitCode}`)
					if (test.uri && test.range) {
						msg.location = new vscode.Location(test.uri, test.range);
					}
					run.failed(test, msg);
				}
				else {
					run.passed(test);
				}
			}
		} catch (err: any) {
			const msg = new vscode.TestMessage(err.message || String(err));
			run.failed(test, msg);
		}
	};

	for (let i = 0; i < queue.length; i += concurrency) {
		if (token.isCancellationRequested) break;
		const batch = queue.slice(i, i + concurrency);
		await Promise.all(batch.map(runOne));
	}
	run.end();
}

async function runDebugSession(run: vscode.TestRun, test: vscode.TestItem, exePath: string, testName: string, requestedDebugger?: string) {
	const debugConfig: vscode.DebugConfiguration = {
		name: `Debug Test: ${testName}`,
		type: 'cup',
		request: 'launch',
		program: exePath,
		args: [testName],
		cwd: '${workspaceFolder}',
		stopAtEntry: false,
		cupRequestedDebugger: requestedDebugger
	};
	let exitCode: number | undefined = undefined;

	const trackerFactory = vscode.debug.registerDebugAdapterTrackerFactory('*', {
		createDebugAdapterTracker(session) {
			if (session.name !== debugConfig.name) return undefined;
			return {
				onDidSendMessage: (message) => {
					if (message.type === 'event' && message.event === 'exited') {
						exitCode = message.body.exitCode;
					}
				}
			};
		}
	});

	const started = await vscode.debug.startDebugging(undefined, debugConfig);
	if (!started) {
		trackerFactory.dispose();
		throw new Error('Failed to start debugger');
	}

	return new Promise<void>((resolve) => {
		const timeout = setTimeout(() => {
			trackerFactory.dispose();
			run.errored(test, new vscode.TestMessage('Debug session timed out'));
			resolve();
		}, 30000);

		const subscription = vscode.debug.onDidTerminateDebugSession((session) => {
			if (session.name === debugConfig.name) {
				clearTimeout(timeout);
				subscription.dispose();
				trackerFactory.dispose();

				if (exitCode === 0) {
					run.passed(test);
				} else if (exitCode !== undefined) {
					run.failed(test, new vscode.TestMessage(`Test failed with exit code ${exitCode}`));
				} else {
					run.errored(test, new vscode.TestMessage('Test debugging was manually aborted.'));
				}

				resolve();
			}
		});
	});
}

function getWorkspaceFolder(uri?: vscode.Uri): string | undefined {
	const folder = uri ? vscode.workspace.getWorkspaceFolder(uri) : vscode.workspace.workspaceFolders?.[0];
	if (!folder) return undefined;
	return folder.uri.fsPath;
}

interface ProcessResult {
	exitCode: number;
	output: string;
}

function killProcessTree(child: import('child_process').ChildProcess) {
	if (process.platform === 'win32') {
		exec(`taskkill /F /T /PID ${child.pid}`, (err) => {
			if (err) console.error('Failed to kill process tree:', err.message);
		});
	} else {
		child.kill('SIGKILL');
	}
}

function spawnStreamAsync(command: string, args: string[], cwd: string, run: vscode.TestRun, token: vscode.CancellationToken): Promise<ProcessResult> {
	return new Promise((resolve, reject) => {
		const child = spawn(command, args, { cwd });
		let outputBuffer = '';
		let resolved = false;

		const done = () => {
			resolved = true;
		};

		let cancelListener: vscode.Disposable | undefined;
		if (token.isCancellationRequested) {
			killProcessTree(child);
		} else {
			cancelListener = token.onCancellationRequested(() => {
				killProcessTree(child);
			});
		}

		const timeout = setTimeout(() => {
			if (!resolved) {
				killProcessTree(child);
				cancelListener?.dispose();
				done();
				reject(new Error('Test process timed out'));
			}
		}, 120000);

		child.stdout.on('data', data => {
			const str = data.toString();
			outputBuffer += str;
			run.appendOutput(str.replace(/\r?\n/g, '\r\n'));
		});
		child.stderr.on('data', data => {
			const str = data.toString();
			outputBuffer += str;
			run.appendOutput(str.replace(/\r?\n/g, '\r\n'));
		});
		child.on('close', code => {
			if (!resolved) { cancelListener?.dispose(); clearTimeout(timeout); done(); resolve({ exitCode: code ?? 1, output: outputBuffer }); }
		});
		child.on('error', err => {
			if (!resolved) { cancelListener?.dispose(); clearTimeout(timeout); done(); reject(err); }
		});
	});
}

async function runBuildTask(cwd: string, run: vscode.TestRun, token: vscode.CancellationToken): Promise<boolean> {
	if (token.isCancellationRequested) return false;
	const buildCommand = path.join(cwd, process.platform === 'win32' ? 'cup.exe' : 'cup');
	try {
		const result = await spawnStreamAsync(buildCommand, [], cwd, run, token);
		return result.exitCode === 0;
	} catch (err: any) {
		return false;
	}
}

function collectTests(item: vscode.TestItem, queue: vscode.TestItem[]) {
	if (item.children.size === 0) queue.push(item);
	else item.children.forEach((child) => collectTests(child, queue));
}

export function deactivate() { }