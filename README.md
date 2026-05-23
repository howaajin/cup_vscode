# Cup for VS Code

[![VS Code](https://img.shields.io/badge/VS%20Code-1.104+-blue.svg)](https://code.visualstudio.com/)
[![License](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

**Cup for VS Code** is the official Visual Studio Code extension for the [Cup Build System](https://github.com/howaajin/cup). It provides native Test Explorer integration, smart debugging, and dynamic entry-point management.

## Features

### Test Explorer Integration
- **Auto-Discovery:** Automatically detects test executables built by Cup and populates the VS Code Test Explorer.
- **Hierarchical Groups:** Tests are organized by group for easy navigation.
- **Run & Debug:** Run or debug individual tests, groups, or all tests directly from the Test Explorer UI.
- **Auto-Build:** Automatically runs `cup` (or `cup.exe`) to build the project before executing tests, ensuring you always test the latest code.

### Smart Debugging
- **Automatic Debugger Resolution:** No `launch.json` required. The extension detects your OS and installed debugger extensions — [C/C++ (ms-vscode.cpptools)](https://marketplace.visualstudio.com/items?itemName=ms-vscode.cpptools) or [CodeLLDB (vadimcn.vscode-lldb)](https://marketplace.visualstudio.com/items?itemName=vadimcn.vscode-lldb) — and selects the appropriate debugger automatically.
- **Quick Entry Selection:** Use the `Cup: Select Debug Entry` command from the Command Palette to pick and launch any entry point without manual configuration.
- **Last-Selected Remembers:** The extension remembers your most recently selected entry point and places it at the top of the list for faster re-launching.

### Live File Watching
- Watches for changes to `cup`/`cup.exe`, `build/cup.dll`/`build/cup.so`, and `build/tests/**`.
- The test tree and available debug targets update automatically in real time as you build.

## Requirements

- **[Cup Build System](https://github.com/howaajin/cup)** — a `cup` or `cup.exe` executable must be present in your workspace root (or built via a `build.c` script).
- A C/C++ debugger extension:
  - [C/C++ (ms-vscode.cpptools)](https://marketplace.visualstudio.com/items?itemName=ms-vscode.cpptools)
  - [CodeLLDB (vadimcn.vscode-lldb)](https://marketplace.visualstudio.com/items?itemName=vadimcn.vscode-lldb)

## Usage

### Running Tests
1. Open the **Testing** view (beaker icon in the Activity Bar).
2. Tests discovered by Cup will appear under **Cup for VS Code Tests**.
3. Click **Run** or **Debug** next to any test, group, or use the top-level buttons to run all tests.

### Debugging an Entry Point
1. Open the Command Palette (`Ctrl+Shift+P` or `Cmd+Shift+P`).
2. Run **Cup: Select Debug Entry**.
3. Choose an entry point from the list. The debugger starts automatically.

## How It Works

This extension communicates with your local Cup executable:

- **Test discovery:** Runs `<test_exe> -print` to enumerate test cases.
- **Entry point discovery:** Runs `cup -print_exe_entries` to enumerate build targets.
- **Build:** Runs `cup` (or `cup.exe`) before test execution.

See the [Cup documentation](https://github.com/howaajin/cup) for details on writing `build.c` scripts, registering entry points via the `ENTRY()` macro, and enabling the testing framework with `set_test_enabled(true)`.

## License

MIT
