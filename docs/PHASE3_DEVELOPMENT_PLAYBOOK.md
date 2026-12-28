# Phase3 開発運用プレイブック（PM整備・レビュー待ち）

2026-12-28 JST。対象はTaskMemoのみ。Phase1/2で作成・検証済みの技術資産を再利用するための運用手順であり、新しい製品仕様・自動配信・組織共通方針ではない。本書の提出だけではPhase3正式完了としない。

## 1. 基点・既存証跡

- 今回の正式開発基点（次回以降は最新の承認済み正式releaseのHEAD/treeを着手時に確認し、今回SHAに固定しない）: `release/issue114-production-candidate` / `4a053901457eae1191bd2e5b2605169e135d74b7`（tree `d2f6aed8708b812f16e282deb5694f47e008b5df`）。PMが12/28 GitHub ref/tree取得で照合。mainは別系統のため混入させない。
- Phase1: [#117](https://github.com/yshtysht8sh10-glitch/TaskMemoApp/issues/117) の未達・Ver3移行、[完了証跡](https://github.com/yshtysht8sh10-glitch/TaskMemoApp/issues/117#issuecomment-7215690764)。Phase2: [PR155](https://github.com/yshtysht8sh10-glitch/TaskMemoApp/pull/155) D1、[PR159](https://github.com/yshtysht8sh10-glitch/TaskMemoApp/pull/159) A1、[PR161](https://github.com/yshtysht8sh10-glitch/TaskMemoApp/pull/161#issuecomment-7215843133) D2/D3、[PR163正式完了証跡](https://github.com/yshtysht8sh10-glitch/TaskMemoApp/pull/163#issuecomment-7867140692)。
- [PR165最終統合](https://github.com/yshtysht8sh10-glitch/TaskMemoApp/pull/165#issuecomment-7881834130)、[配信証跡](https://github.com/yshtysht8sh10-glitch/TaskMemoApp/pull/165#issuecomment-7881465748)：12/20 Hosting限定配信済み、version ace0672f2ab35659。全体1441 PASS / 0 FAIL / 48 skip、標準保護237 PASS、隔離Firestore27 PASS、Functions補助10 PASSは過去PL報告値。skipはPASSに加算しない。今Phase3での再実行値ではない。
- [04Unit進捗原本（読み取り）](https://docs.google.com/document/d/1-E2O_lLt-oL3CwW06s0qQ_bvJmTZOu2Cx4fmu96XF5I/edit)、[12/20 Owner報告](https://nexushqworld.slack.com/archives/C0CHYFK4L9G/p1797747828104849) と一致する既存状態を維持。Phase3の独立した正式完了チェックリストは確認範囲（release tree、関連Issue/PR、Slack、Unit原本）で発見できず、以下の判定ゲートをLead/本人の12/28承認済み指示に沿ってPMが具体化する。異なる既存承認条件が見つかれば上書きせずPMへ報告する。

## 2. 再利用する技術資産（ファイル存在と既存証跡の棚卸し）

| 領域 | 現行資産（代表） | 再利用・保証の限界 |
|---|---|---|
| 保存・atomic CAS | [#116契約](ISSUE116_ATOMIC_SAVE.md)、`src/sync/issue116AtomicPersistence.test.ts`、`indexedDbApplicationStorage.test.ts`、`taskMemoApplicationStore.test.ts` | 保存前提・失敗時原本/History/Outbox保持。Native別プロセス等まで保証しない |
| Ver3移行・非互換保護 | `src/sync/dataVersion.ts`、`dataVersion.test.ts`、`productionVersionScope.test.ts`、`version3RecoveredCopy.test.ts` | schema/dataVer境界、旧データ保全、非互換停止。gateをclientで補完しない |
| 同期・競合 | `src/sync/taskMemoV2SyncController.test.ts`、`revisionModel.test.ts`、`firebaseEmulatorV2.e2e.test.ts` | revision/receipt/Outbox再開、隔離Rules試験。一般全属性競合解決・実Firebase疎通は別 |
| 編集・再起動 | `src/hooks/useEditorAutosave.test.tsx`、`useTaskMemoSync.webStartup.test.tsx` | 保存競合、起動/再開保護。#160の先行編集解禁は未実装・対象外 |
| Routine/履歴 | `src/domain/routine.test.ts`、`routineResults117.test.ts`、`completionHistory.test.ts`、`regressionScenarios.test.ts`、[#96契約](ISSUE96_ROUTINE_DEADLINE_ORDER.md) | 発生・実績・元日付・完了/未達/スキップ/取消・Undo/Redoを維持 |
| 通常backup/recovery | `src/services/nodeBackup.test.ts`、`src/utils/v2RecoveryBackup.test.ts`、`public/v2-recovery-backup.html/js`、`public/v2-cloud-recovery.html/js` | raw救出・読込/互換の既存境界。A1 iPhone生成/保存は受入済、完全復元・実データimportを承認済みとしない |
| 標準試験 | `package.json` の `test:data-protection` / `test:data-protection:emulator`、`scripts/run-final-rc-emulator-tests.mjs`、`scripts/data-protection-runner.test.mjs` | 14対象ファイルおよび隔離Firestore/Functions補助、誤接続拒否。実行方法は [TESTING.md](TESTING.md) |
| 開発規約・既存文書 | [AGENTS.md](../AGENTS.md)、[TESTING.md](TESTING.md)、[DATA_MANAGEMENT_MATRIX.md](DATA_MANAGEMENT_MATRIX.md)、[WEB_V2_RECOVERY_2026-10-01.md](WEB_V2_RECOVERY_2026-10-01.md)、[ISSUE117_LOCAL_IMPLEMENTATION_HANDOFF.md](ISSUE117_LOCAL_IMPLEMENTATION_HANDOFF.md) | 後3件は過去時点の設計・復旧記録。現行Ver3保証の代替にしない。旧資産を削除・巻き戻さない |

#107のintent/durability/authority等の大規模再設計、A2/registry、#153の外部AI Ver3復旧は今回の追加実装対象外。既存保護を弱めない。

## 3. 一連の開発・レビュー手順

1. PM: Issueの本人要望、既存仕様、受入条件、承認範囲、基点とリスク、未確定点を提示。PLは開始前に5時間枠・週間枠・リセット予定・RunJourneyとの競合を確認。TaskMemoの既存10%以下停止と、共有枠のより厳しい本人承認済20%温存条件を考慮し、現行条件に従う。不明ならCodex作業着手を保留。消費見積と実績を混同しない。
2. PL: 既存ファイル・テストを検索し再利用、専用branch/Issue単位PRを作成。必要な回帰テストを先に作成し、期待理由のFAIL→最小修正→focused PASS→関連→全体/型/lint/diff/Web export。保存・同期・Routine改修は標準保護試験および隔離Emulatorを必須とする。文書だけの変更では対象差分/参照/手順整合を確認し、標準試験の再利用性認定はPhase3 PLチェックで行う。
3. 独立レビュアー（実装/文書作成担当とは別の担当・コンテキスト）: 固定commit SHAと承認範囲から自分で差分・既存契約を確認。実装者の結論の追認ではなく反例を検討し、必要な独立試験を実行。Critical/Major/Minor、結果（APPROVED / CHANGES_REQUESTED）、実施試験・未検証・証跡をPRへ記録。Critical/Major未解決またはレビューなしは進行停止。修正でSHAが変われば差分再レビュー。MinorはPMが明示扱いを決める。独立レビューの能動的な証跡確認を残し、消費節約を理由に省略しない。
4. PL/リリース担当: 実環境の確認は隔離DEV/合成データを優先。DEV/Production project・site・config・target・bundle内設定を明示照合し、Metro/Expo cacheの古いbundle混入に注意（PR165先例）。実Firebase・実端末は自動試験と別結果。実データログ・秘密・バックアップ原本を公開PRに添付しない。
5. PM: 独立判定・検証報告・未確認・受入条件を突合。本人の配信承認が必要な場合は固定候補と範囲を提示し承認前には配信しない。承認済候補のhash/tree・環境を直前/直後照合、本人受入、別途正式統合承認、ff-only、Issue Close判定を分離。差異や失敗なら停止・保全、報告と再開判断を先行。実環境での変更/移行/復元は個別承認の範囲内のみ。

PR/Issueに残す最小記録: 担当、対象Issue/基点/候補SHA、意図と変更許可ファイル、コマンド/結果（PASS/FAIL/SKIP・exit code）、未検証と理由、独立レビューリンク/対象SHA、環境識別、本人承認範囲、現時点の状態と次の担当。枠不足時はここまでをセーブポイントとして終了する。

## 4. Phase3正式完了ゲート（今回）

| 条件 | 12/28 PM状態 | 残作業・証跡 |
|---|---|---|
| 既存資産と残作業整理・正式基点照合 | 棚卸し済（GitHub確認） | 独立レビュアーが参照先と保証限界を照合 |
| 開発ルール・標準試験・独立レビュー手順の整備 | 文書候補整備 | AGENTS/TESTINGから到達可能か、既存契約を弱めないかレビュー |
| 再利用可能性 | コマンド定義・guard確認済、現在の実行未検証 | PLが候補の隔離環境で標準保護＋Emulatorを再実行し、具体的なRoutine受入テスト候補を既存資産に割当 |
| 独立レビュー・差分安全 | 未実施 | docsのみ・既存仕様維持・安全境界・独立コマンド確認、指摘解消 |
| 正式運用への統合とPM最終判定 | 未実施 | PMが証跡と別途統合承認条件を確認し正式releaseへ文書のみff-only反映を指示、remote差分確認後Phase3完了判定 |

Phase3それ自体は製品の挙動を変更しない。過去Phase2 iPhone A1生成/保存受入は再利用可能な過去証跡であり、今回の新しい本番受入としない。実DEV同期はPR165で未実施、#160定量実測も未確認。今回の文書認定に本番アクセス・新規配信・実データ移行/復元・本人端末操作を追加しない。実環境でのみ可能な項目は後続リリースゲートに残す。

## 5. PL向け残作業（Phase3のみ）

- 最新残量を記録し、共有枠・RunJourney優先と温存条件が満たせない場合は停止。利用枠不明時は実行しない。
- cleanな専用worktree。候補SHA、基点、差分が AGENTS.md / docs/TESTING.md / docs/PHASE3_DEVELOPMENT_PLAYBOOK.md のみであることを確認。ファイル存在・コマンド対応・diffチェック。
- [TESTING.md](TESTING.md) の標準2コマンドをローカル隔離環境で一回ずつ実行（環境依存の失敗は記録し、無断で修正しない）。既存12/20証跡を基準に件数差、skipと補助試験を区別。製品コード・lock/設定変更がないことを確認し、製品フル試験は過去同一実体の証跡で参照、再実行が必要と判断された場合は余力とPM承認を確認する。
- 独立レビュー担当に文書と基点・候補SHAを提示。独立の参照解決・安全guard/negative test・具体的な再利用チェックを依頼。必要最小の独立試験で確認し、結果をPRへ。未検証は明示。承認なしで統合しない。本人に二重報告を要求せず、PL→PMは1件の証跡報告に集約。
- 次段階の準備（設計/改修はまだしない）: [#130](https://github.com/yshtysht8sh10-glitch/TaskMemoApp/issues/130) は元発生日と実効移動日の分離・対象回以外の不変、拒否DnDのno-op、履歴/同期/Undo/Redo/再起動/backupを既存試験と紐付ける。 [#96](https://github.com/yshtysht8sh10-glitch/TaskMemoApp/issues/96) は現時点Closedで過去仕様は同一bucketの順序変更と別bucket no-op。後続要望との区別をPMに報告し、再Openや仕様変更を無断確定しない。
- PL報告: quota開始/終了・消費実績、候補SHA、参照確認とdiff、標準保護/Emulator件数・失敗/skip、独立レビューリンクと判定、残作業、正式統合可否。Phase3完了・Routine着手の判定はPMへ戻す。

今回行わないこと: Routine修正（#130/#96）、製品コード変更、Production/DEV配信、実データ操作、main統合、Issue Close、新規機能、iOS Native化。

## 6. Lead条件付き承認への対応（2026-12-28）

### 証跡再利用とリスク別検証
同一候補SHA・同等の依存lock、設定、環境、fixture、コマンド、期待値で、成功ログと対象テスト一覧を追跡できる場合に既存証跡を再利用する。全体試験に含まれる標準保護の同一ケースは重複実行せず、対象一覧・結果を照合して記録する。隔離Emulator等の全体試験に含まれない項目は別実行。変更後SHAでは影響範囲を再評価し、文書のみの差分で製品実体・条件が同一と確認できる場合に限り過去証跡を参照し、今回実行と区別する。今回Phase3の標準2コマンド再実行はLead指示どおり必須。独立レビューは証跡の妥当性、独自反例・境界・保護条件を中心にし、必要な独立試験を実施する。既存品質ゲートを弱めない。

| 変更リスク | 検証範囲（既存TESTING.mdの必須条件を維持） |
|---|---|
| 文書のみ | 差分・参照・手順整合、製品実体不変 |
| UI | focused/関連/全体、型・lint・diff・Web export、影響する操作の実機確認 |
| Domain | focused FAIL→PASS、関連/全体、型・lint・diff、該当Web export、境界・履歴 |
| 保存・同期・Routine | 上記＋標準保護・隔離Emulator、競合・再起動・失敗時保全 |
| データ構造・移行 | 上記＋旧fixture、移行冪等性、互換・backup/復旧、原本保持 |
| 本番配信 | 固定候補・環境・hash照合、独立レビュー、個別承認、事後確認・本人受入・正式統合 |

### 生産性記録
Issue/PRの既存報告に一行ずつ追記：開発/試験/レビュー実時間、Codex開始終了時の5時間/週間残量とリセット・共有消費の有無、本人作業時間、再利用した設計・試験・証跡と省略した重複作業。測れない値は未計測とし、共有枠差分を当該Issue消費と断定しない。#130/#96対応を初回測定対象とし、根拠のない削減率は設定しない。

### Routine設計資産（Lead指定、後続工程で原文照合）
- [#130](https://github.com/yshtysht8sh10-glitch/TaskMemoApp/issues/130)：日付移動問題。
- [PR131](https://github.com/yshtysht8sh10-glitch/TaskMemoApp/pull/131)：D1/D2承認済み論理設計を再利用。
- [PR134](https://github.com/yshtysht8sh10-glitch/TaskMemoApp/pull/134)：D3同期/D4移行復旧の未承認設計。技術的ブロッカー未解消扱い。未解決点に集中し、承認済みとしない。
- [#96](https://github.com/yshtysht8sh10-glitch/TaskMemoApp/issues/96)：既存並べ替え契約。無条件再Open禁止。

Phase3の正式統合・PM完了判定後にRoutine設計・実装へ進む。年内困難なら品質を落とさずLeadへ報告する。
