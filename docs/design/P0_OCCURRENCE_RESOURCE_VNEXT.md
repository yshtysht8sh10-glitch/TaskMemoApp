# #130 P0：Occurrence専用resource契約候補

状態：**提案・未承認**。基点 `4a45fc0712af9a921c1845556225001f1bc6a246`。製品実装、形式番号割当、Rules変更、移行、配信の許可ではない。

正本として再利用する設計：
- [PR131 D1/D2（b8d49943）](https://github.com/yshtysht8sh10-glitch/TaskMemoApp/tree/b8d49943/docs/design/occurrence-reschedule)。identity、anchor、暦区間、T1、atomic schedule/rank、属性補償を変更しない。
- [PR134 D3/D4（fb01c153）](https://github.com/yshtysht8sh10-glitch/TaskMemoApp/tree/fb01c153/docs/design/occurrence-sync-recovery)。33ケースと全データmappingは再利用し、以下に差分だけを示す。
- [現Ver3の不足再現](https://github.com/yshtysht8sh10-glitch/TaskMemoApp/pull/134#issuecomment-8149975143)。whole-Node勝者への新field追加は採用しない。

## 1. 採用候補と正本境界

**Routine意味操作だけを専用authorityへ集約する方式**を比較候補とする。本文等の一般Node同期は現行のまま残す。#107全機能、汎用publisher、4モード、registryは接続しない。物理collection/store名と形式番号は未割当で、以下は論理resource名。

|resource|正本と必須情報|既存Nodeとの境界|
|---|---|---|
|RoutineControl|binding、enrollmentId、controlVersion、定義config/lifecycle/policyの不変来歴とhead、release根拠、元Node対応|enroll後のrule/close/reopenはここへの操作。Node内の同fieldは投影であり第二の正本にしない|
|Occurrence|`(definitionId, originalDateKey)`、不変anchor/source閉包、schedule/rank/outcomeのheads・値・候補、適用結果来歴|元日付をtarget日へ変換しない。本文編集によるNode全置換で変更されない|
|Command|binding/opId、actor/localSeq、groupId、writeSet、observed heads、依存操作、観測outcome/source、完全payload|moveはschedule+rankの一command。rank-onlyはrankのみ。日別実績操作も元refへ作用|
|Receipt/Result|不変受領事実、過去reflection、現在のresolved/conflict/dependency-pending/rejected/protectedを別保持|受領通知だけでローカル原操作を廃棄しない。旧receiptの一括再生は禁止|

enrollment済Routineのrule/close/結果/延期/順位は同じ新契約に参加させる。延期だけ新store、rule/closeだけ旧Nodeという構成は、生成根拠を並行変更できるため不可。未enrollの旧Routineは旧表示のまま、延期操作は不可。既存の結果・履歴は移行で保全し、現在ruleで過去回を生成し直さない。

物理分離はwhole-Node上書きによる延期消失を避ける利点があるが、cross-resource整合・backup・writer境界のコストがある。Node内の大きなoptional mapだけでこれらが解決するとは扱わない。専用管理方式の最終採用は別承認。

## 2. 最小wire・因果・atomic group

論理wireは次を必須とし、旧SyncOperationへcastしない。

```text
Binding = { uid, scope, generation, enrollmentId, contractVersion }
Command = { binding, opId, actorId, localSeq, groupId,
  target: OccurrenceRef | RoutineControlRef,
  kind: anchorAndMove | move | reset | rankOnly | outcome | resolve | compensate | config | lifecycle,
  members: complete ordered member payloads,
  observed: { scheduleHeads, rankHeads, outcomeHeads, sourceRefs, controlHeads },
  dependencies, originalCommandRefs, immutablePayload }
```

全headは不変操作参照のfrontier。端末時計や単一Node revisionを因果関係に使わない。opId同一・payload同一は再配送、異payloadは保護。参照はbindingを含む完全一致で照合し、未知版・欠落closure・別UID/scopeは原本保護して成功にしない。

- move/reset/そのUndoはscheduleとrankの両headsを観測し一groupとして扱う。両属性の別々の勝者を混ぜない。rank-onlyのUndoはrankのみ、schedule contextも検査する。
- 同属性の並行操作はgroup全体の候補として保全。resolveは観測した候補全headを参照する。headが変わった旧Undoを無条件適用しない。同値でも新headなら再検査する。
- 本文や別refの変更は独立合成。pendingを因果基点で観測したmoveと並行outcomeは元ref上で合成し、既に確定結果を観測した通常DnDは拒否する。受信時のcurrent値だけで先着拒否しない。
- 不変anchorは初回moveと同一group。同semantic anchorは一identityへ、異semanticなら同一refの候補へ。別Taskに分裂させない。sourceのrule/close/policyが意味を変える並行操作は根拠候補を保持する。
- HistoryはPR131 D2のbefore/after、writeSet、両属性head、group/source、原commandと補償参照を保存。旧Node snapshot全体の復元を新属性Undoの実装に使わない。

決定的reducerのexact値schema、canonical codec、候補group同士の依存closureとresolveの妥当性はP1前に固定する必要がある。本書の概念wireだけを実装可能な完成仕様とは判定しない。

## 3. 専用authority・ローカル保存（B契約との差分）

クライアントは専用authorityへ不変commandを提出する。サーバー側は認証binding・契約版を照合し、RoutineControlのversionを同じtransactionで読んで、command受領記録・単調なroutine内sequence・結果を耐久化する案。同一opIdの再送は保存済み結果を照会し、後続状態を古い応答で置換しない。

欠落dependencyは受領済みでも未反映として耐久保持する。受領と反映を同transactionで確定できる正常系でも、UI/ledger上の事実は分離する。現在conflictになっても過去reflectionを消さない。server logと結果の完全対応、missing op/同ID異payload/結果欠落、全件取得不能を検出し、最大seqや件数だけで同期完了にしない。取得上限を超えた場合は停止し、切り捨てて成功にしない。

ここは**PR134の汎用publication/cutを、Routine専用の耐久command/結果読取契約へ置換する提案**である。認証された同一snapshotの取得、全command/member/result対応、単調性、応答喪失照会、競合候補保全に関する保証対応の独立承認が必要。既存RecoveryGuardや#107 APIの意味を変えない。読取API・完全性manifestの物理形式は未決。

ローカルでは既存atomic CAS/Journalを流用し、binding・anchor/source・command・heads/candidates・History・receipt/reflection・pending受信・保護を一保存候補に束縛する。CAS成功前に採番消費・メモリ確定・原操作退役をしない。起動時に参照閉包/原payload/binding/世代を検証。不明raw、Journal、保存応答喪失は原本を保護して停止する。

同期完了は、未受領0・awaiting0・現在conflict0・dependency-pending0・rejected未処置0・protection0・現役server確認済みの全条件。過去appliedの有無だけでは判定しない。offlineは検証済anchorへの意図を耐久保存できるが、未知sourceの初回anchor/新policyを端末時計で確定しない。

## 4. T1：未供給の条件を閉じたまま扱う

新zone/policy編集UIは今回対象外とする候補でも、旧Routineの初回adoptionがT1検証を必要とする点は消えない。旧zone不明はunknownのまま、本人の採用確認は歴史的zoneの証明ではない。

T0の確認とT1の原子的確定を分け、T1に現役Auth/binding/control/config/lifecycle/policy、未anchor分を含むrelease済み集合とF(T1)、`B > F(T1)`・新zoneのB開始instant>T1を再評価する。全producerのfence、時間の線形化点または保証された不確実幅、同transactionの要求結果保存が必要。時間経過で不成立なら旧区間・元ref/instant・要求/証拠を保持して拒否し、Bを自動変更しない。

通常Firestore transactionはstate直列化の部品になるが、事前時刻やrequest受理時刻をcommit時刻と同一視しない。server SDK/Admin writerもRulesを迂回できるため、全writer参加を別途証明する。専用endpointを置いただけでT1成立とはしない。

**今回の判定はBLOCKED**。実時刻providerの仕様/強制点・全writerの実fenceが未確定。模擬時計PASSを実provider証明にしない。既知anchor限定案は既存Routineの初回adoptionを利用不能にする可能性があり、一般の今回分延期が完成したとはいえない。T0でfreezeしてreleaseを止める代案もD1変更であり無断採用しない。

## 5. 旧writer拒否とD4移行・復旧

既存Ver3 gateは旧Ver3を区別しない。新対応dataVerと別ローカルscopeを使う候補を評価するが、番号/実Rules/切替は未承認。単なるclientVersion自己申告を能力の証明にしない。

新形式有効時は旧Node書込経路をサーバーで閉じ、専用resourceへの直接書込も拒否し、承認したcommand受付だけから意味操作を行う構成を候補とする。本文等のNode更新はprotected projection fieldを変えないか、同一controlに束縛する。Web/複数tab/PWA/再送/復元/Functions/Admin/外部AIの全経路を列挙し、AdminはIAMと実行コード/運用停止を含めて個別確認する。既存gateを変更するだけで全writer停止済みとはしない。registry/新epoch基盤は再開しない。

PR134 D4の全永続catalogを再利用する。差分mappingは以下。

|旧データ|新候補・照合|成功不可条件|
|---|---|---|
|Routine定義/retained/旧rule|同IDのControl baseline＋不変sourceと旧raw対応|zone・発生根拠・元instant不明、close後回を欠落|
|History/outcomes/取消|元refのresult baseline、優先規則と両原値|現在周期から日付再生成、取消を欠落に変換|
|override/null/rank|元refへ旧有効予定・明示reset来歴・rank baseline|未来ISOのclamp、旧overrideをanchor baseと混同|
|Outbox/receipt/History/draft|旧scope保全＋already-represented/provable-unapplied/unresolvedの証拠分類|ACKだけで廃棄、旧完了を全再送、全Node Undoを適用|
|通常Node/常設メモ/設定/unknown|全永続catalogの意味・raw・所有境界保持|対象外として削除、raw backupだけで機能引継ぎ完了扱い|
|backup|通常backupの新resource参照・原command/候補/補償情報を含む形式対応|Node JSONだけで完全復元可能と主張|

移行は明示一回。入力回収→編集確定→全writer freeze/drain→通常backup＋raw保全/読戻し→同sourceで候補構築/意味照合→同fence下でactive pointer切替→端末検証。未回収/未分類/unknown/Journals不明は停止。source照合から切替まで不変である条件を要求し、二回read一致だけで排他成立としない。

失敗時は同migrationId/sourceの検証済候補だけ再利用し、原本を削除しない。応答喪失はcontrolと不変要求結果を照会し、不明なら保護停止。旧offline端末は旧scopeの原操作を退避して明示intake。rollbackは新形式を理解する互換client/forward fixが基本で、旧clientへpointerを戻さない。

**D4はBLOCKED**。物理catalog/backup形式、旧Historyの機能的引継ぎ、zone確認UX、全writerの継続fenceを未確定のまま残す。A2完全復旧を再開する計画ではなく、今回変更する形式を壊さない必要条件である。

## 6. 受入・判定・次の最小工程

|ゲート|既存計画の再利用|追加する最小反例/条件|
|---|---|---|
|D3|D301-319、R-F2、D2 Undo|前回2反例（本文とmove/別回move）を新resourceで保存。moveとrank-only、同値新headのUndo、group member欠落、receipt後conflict、JSON再起動で原操作まで照合|
|T1|D320-326|未anchor F進行、初回adoptionとrule/close、旧writerの遅延commit、成功応答喪失。実provider以外は未証明|
|D4|D401-407|新旧scopeの同ID共存、旧Ver3再送、Nodeだけのbackup拒否、History/draft不足、切替中crash、rollbackとの排他|

今回は新PoC/製品試験なし。既存pure reducerの不足再現を再利用し、未決providerをmock実装して成功件数を増やさない。標準保護/Emulatorは将来の承認済実装後に適用する。

**次の最小単位は実装ではなく、(a) exact wire/authority読取契約、(b) T1実供給の成立性または明示仕様変更、(c) 新互換境界とD4の対象別catalogを固定する設計判断。** 特に初回adoptionが成立しなければ既存Routineへ延期を提供できず、有用性を満たさない。年内目標を理由にこのゲートを外さない。

見積（仮説、実績でない）：上記設計判定1〜3時間、pure隔離2〜4時間、保存/同期/移行・復旧1〜3開発日、UI/回帰/独立レビュー0.5〜1日。T1未供給のため総工数の上限と12/31完了は確約不可。Codexは次の設計単位を共有5h枠最大10ptで区切り実測更新、実装単位10〜25ptは未検証の仮計画値。本人には将来のzone/adoption判断・端末静止/backup・実機受入が必要で、現在の本人操作は0。
