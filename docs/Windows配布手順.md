## 実装後のWindows配布EXE更新とホットキー登録確認

アプリケーションまたはシステムの機能追加・修正を実装したときは、毎回、検証とレビューでの修正を終えた後に以下の手順を実行する。ユーザーがWindows環境への反映を明示した場合も実行する。

文書、テスト、Git設定、`AGENTS.md`、開発用の検証・CI・監視設定だけを変更した場合は実行しない。

この手順の対象は、Tauriアプリ本体とRust製ホットキーランチャーの再ビルド、配布EXEの更新、スタートメニューショートカットとログオン設定の再登録、および非UI検証である。再ビルド対象はこの2つに限定し、旧Python実装など別の実装はビルドしない。

### 実行手順

1. `git status --short --branch` で現在のブランチと未コミット変更を確認する。
2. 次のコマンドで `MarkdownQuickMemo.exe` の起動状態を確認する。

```powershell
Get-Process -Name "MarkdownQuickMemo" -ErrorAction SilentlyContinue
```

1. `MarkdownQuickMemo.exe` が起動中の場合は強制終了しない。未保存内容を失わないよう、ユーザーへ `Alt + F4` で完全終了するよう依頼し、終了報告を待つ。報告後、手順2のコマンドを再実行し、プロセスが存在しないことを確認してから進む。
  - `MarkdownQuickMemoHotkey.exe` はビルドスクリプトが停止するため、この時点でCodexが停止する必要はない。
2. 次のコマンドを実行する。

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\build.ps1
```

   このスクリプトは、アプリ本体が終了済みであることを再確認し、ホットキーランチャーを停止した後、必要なテストとlintを実行する。その後、Rust製ホットキーランチャーとTauriアプリ本体をリリースビルドし、次の配布EXEを更新する。

- `dist\MarkdownQuickMemo\MarkdownQuickMemo.exe`
- `dist\MarkdownQuickMemoHotkey\MarkdownQuickMemoHotkey.exe`

1. ビルドが正常終了し、ログに上記2つの配布EXEが作成されたことが表示されていることを確認する。
2. 次のコマンドで、スタートメニューショートカット、ホットキー設定、およびログオンタスクを再登録する。

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\create_shortcut.ps1 -Hotkey "CTRL+ALT+M"
```

   登録スクリプトは既存のホットキーランチャーを停止し、再登録したログオンタスクまたはRunキーのフォールバックからランチャーを再起動する。
7. 待機用のTauriプロセスが起動するまで必要に応じて短時間待ち、次のコマンドで非UI検証を実行する。

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\verify_tauri_install.ps1 -ExpectedHotkey "CTRL+ALT+M"
```

1. コマンドが正常終了し、出力されたJSONで次の状態を確認する。
  - `ExecutableExists` と `LauncherExists` が `true`。
  - 通常は `ScheduledTaskExists` が `true` で、タスク `Markdown Quick Memo Hotkey` の実行ファイルが配布済みランチャー、引数が空、優先度が `4`、多重起動設定が `IgnoreNew`、状態が `Running`。
  - タスク登録時は `RunFallback` が空である。タスク登録に失敗して `HKCU:\Software\Microsoft\Windows\CurrentVersion\Run\MarkdownQuickMemoLauncher` へフォールバックした場合は、その事実を報告する。
  - `LegacyRunValuesRemoved` が `true`。旧Runキー値 `MarkdownQuickMemo` と `MarkdownQuickMemoHotkey` が残っていない。
  - `ConfiguredHotkey` が `CTRL+ALT+M`。
  - `TauriProcessCount` が1以上、`RustLauncherProcessCount` が1。
2. プロセスの準備待ちが原因で検証に失敗した場合だけ、短時間待って手順7をもう一度実行する。再度失敗した場合は繰り返さず、失敗項目と出力を報告する。

### 完了判定

- アプリ本体の終了を確認してからビルドを開始している。
- Tauriアプリ本体とRust製ホットキーランチャーの配布EXEが更新されている。
- ショートカットとログオン設定の再登録が成功している。または、タスク登録失敗時のRunキーフォールバックを明示している。
- `verify_tauri_install.ps1` による非UI検証が成功し、上記の期待値を満たしている。
