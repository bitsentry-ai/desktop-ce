# Changelog

Every version below 1.0 is a beta. Each section covers one minor version up to its last patch, which is the one with a tag. See [Versions](README.md#versions) for the rule.

## 0.12.15 - 2027-01-02

Connectors and MCP.

### Breaking

- Rename plugins and integrations to connectors ([#507](https://github.com/bitsentry-ai/desktop-ce/pull/507))

### Added

- **mcp:** Let desktop agents use your own mcp servers ([#509](https://github.com/bitsentry-ai/desktop-ce/pull/509))
- **mcp:** Let other apps use bitsentry with a personal key ([#511](https://github.com/bitsentry-ai/desktop-ce/pull/511))
- **connectors:** Show what can be connected as a catalog ([#518](https://github.com/bitsentry-ai/desktop-ce/pull/518))
- **tutorial:** Cover every feature in the help tours ([#523](https://github.com/bitsentry-ai/desktop-ce/pull/523))

### Changed

- **desktop:** Group the sidebar and rename incidents to chats ([#521](https://github.com/bitsentry-ai/desktop-ce/pull/521))
- **connectors:** Install each connector from the releases of its own repository ([#522](https://github.com/bitsentry-ai/desktop-ce/pull/522))

### Fixed

- **runbooks:** Show new connectors in steps without a restart ([#510](https://github.com/bitsentry-ai/desktop-ce/pull/510))
- **mcp:** Update the mcp server packages to patched versions ([#512](https://github.com/bitsentry-ai/desktop-ce/pull/512))
- **runbooks:** Hide logins typed into http headers in run results ([#513](https://github.com/bitsentry-ai/desktop-ce/pull/513))
- **runbooks:** Hide typed logins in the runbook copy of a run ([#515](https://github.com/bitsentry-ai/desktop-ce/pull/515))
- **release:** Build the Mac app again, and give every connector its real version
- **tickets:** Guard public log placeholders and map my bucket to itop ([#501](https://github.com/bitsentry-ai/desktop-ce/pull/501))
- **tickets:** Keep required fields the ticket has when assigning ([#527](https://github.com/bitsentry-ai/desktop-ce/pull/527))
- **release:** Send usage and crash reports again. The apps before 0.12.15 had no address to send them to, and missed a part of the crash reporter
- **telemetry:** Name the edition in usage and crash reports, so CE and Pro can be told apart

## 0.11.43 - 2026-12-29

Security and reliability.

### Added

- **chat:** Show stopping on the send button until a stop finishes ([#464](https://github.com/bitsentry-ai/desktop-ce/pull/464))
- **runbooks:** Show and warn about raw shell parameters ([#465](https://github.com/bitsentry-ai/desktop-ce/pull/465))

### Fixed

- **agents:** Keep recent chats loaded when the system clock changes ([#469](https://github.com/bitsentry-ai/desktop-ce/pull/469))
- **incidents:** Name the ai provider a runbook draft sends data to ([#472](https://github.com/bitsentry-ai/desktop-ce/pull/472))
- **runbooks:** Keep the saved model when an edit names none ([#474](https://github.com/bitsentry-ai/desktop-ce/pull/474))
- **runbooks:** Run an ai step on the coding agent it names ([#476](https://github.com/bitsentry-ai/desktop-ce/pull/476))
- **runbooks:** Run an ai step without a provider on the default ([#477](https://github.com/bitsentry-ai/desktop-ce/pull/477))
- **incidents:** Show the working state while the first message is sent ([#480](https://github.com/bitsentry-ai/desktop-ce/pull/480))
- **chat:** Translate tool errors and step fields and reasoning levels ([#481](https://github.com/bitsentry-ai/desktop-ce/pull/481))
- **runbooks:** Keep parameter values from running in shell steps ([#461](https://github.com/bitsentry-ai/desktop-ce/pull/461))
- **desktop:** Stop the app window from connecting to other hosts ([#462](https://github.com/bitsentry-ai/desktop-ce/pull/462))
- **agents:** Keep the newest chat when several finish at once ([#468](https://github.com/bitsentry-ai/desktop-ce/pull/468))
- **agents:** Remove the unused model list request from the app window ([#471](https://github.com/bitsentry-ai/desktop-ce/pull/471))
- **agents:** Keep text in an attached file from posing as instructions ([#475](https://github.com/bitsentry-ai/desktop-ce/pull/475))
- **agents:** Mark hidden characters in ticket approval requests ([#463](https://github.com/bitsentry-ai/desktop-ce/pull/463))
- **agents:** Keep text in tool results from posing as instructions ([#479](https://github.com/bitsentry-ai/desktop-ce/pull/479))
- **runbooks:** Mark hidden characters in run results ([#466](https://github.com/bitsentry-ai/desktop-ce/pull/466))
- **agents:** Mark hidden characters in ticket cards and tool calls ([#473](https://github.com/bitsentry-ai/desktop-ce/pull/473))
- **agents:** Mark hidden characters when approving runbooks ([#470](https://github.com/bitsentry-ai/desktop-ce/pull/470))
- **runbooks:** Keep values inside their field in json request bodies ([#478](https://github.com/bitsentry-ai/desktop-ce/pull/478))
- **runbooks:** Refuse windows shell steps with more than one line ([#488](https://github.com/bitsentry-ai/desktop-ce/pull/488))
- **runbooks:** Hide secure values in shell trace output ([#486](https://github.com/bitsentry-ai/desktop-ce/pull/486))
- **incidents:** Show the draft status when tool output is compact json ([#485](https://github.com/bitsentry-ai/desktop-ce/pull/485))
- **agents:** Fold only table rows that are the same in every part ([#483](https://github.com/bitsentry-ai/desktop-ce/pull/483))
- **runbooks:** Keep values inside their field in plugin input and login ([#484](https://github.com/bitsentry-ai/desktop-ce/pull/484))
- **runbooks:** Send text that starts with brackets as plain text ([#491](https://github.com/bitsentry-ai/desktop-ce/pull/491))
- **agents:** Treat text from files as data in chat and runbooks ([#482](https://github.com/bitsentry-ai/desktop-ce/pull/482))
- **runbooks:** Warn about raw parameters in http and plugin steps ([#490](https://github.com/bitsentry-ai/desktop-ce/pull/490))
- **agents:** Keep step logins and secret headers from the model ([#489](https://github.com/bitsentry-ai/desktop-ce/pull/489))
- **agents:** Keep two new runbooks from one chat apart ([#492](https://github.com/bitsentry-ai/desktop-ce/pull/492))
- **chats:** Show the login label on the run approval card ([#493](https://github.com/bitsentry-ai/desktop-ce/pull/493))
- **runbooks:** Refuse values that bash reads as code or numbers ([#487](https://github.com/bitsentry-ai/desktop-ce/pull/487))
- **agents:** Never move saved step secrets to another server ([#495](https://github.com/bitsentry-ai/desktop-ce/pull/495))
- **runbooks:** Refuse values that eval trap and sh -c read as code ([#494](https://github.com/bitsentry-ai/desktop-ce/pull/494))
- **runbooks:** Hide a login that a server repeats from the models ([#496](https://github.com/bitsentry-ai/desktop-ce/pull/496))
- **runbooks:** Check long shell steps in linear time ([#497](https://github.com/bitsentry-ai/desktop-ce/pull/497))
- **runbooks:** Limit the size of a step with its values filled in ([#498](https://github.com/bitsentry-ai/desktop-ce/pull/498))
- **runbooks:** Stop the crash when a chat looks up more than 20 runs ([#504](https://github.com/bitsentry-ai/desktop-ce/pull/504))
- Keep oauth secrets out of sqlite and stop losing queued messages ([#502](https://github.com/bitsentry-ai/desktop-ce/pull/502))
- **tickets:** Show failed when itop cannot find a submitted record ([#505](https://github.com/bitsentry-ai/desktop-ce/pull/505))
- **agents:** Keep personal claude connectors out of chats ([#508](https://github.com/bitsentry-ai/desktop-ce/pull/508))

### Faster

- **chat:** Keep long answers smooth when they contain code ([#500](https://github.com/bitsentry-ai/desktop-ce/pull/500))
- **runbooks:** Start without loading the transcript of every old run ([#499](https://github.com/bitsentry-ai/desktop-ce/pull/499))

## 0.10.44 - 2026-12-24

Antigravity, usage page and provider sign-in.

### Added

- **coding-agents:** Add antigravity and an agent-providers package ([#408](https://github.com/bitsentry-ai/desktop-ce/pull/408))
- **runbooks:** Add awaiting_review run status ([#410](https://github.com/bitsentry-ai/desktop-ce/pull/410))
- **desktop:** Add usage page and provider sign-in and share results ([#409](https://github.com/bitsentry-ai/desktop-ce/pull/409))

### Fixed

- **core:** Export the worker v2 runbook schemas subpath ([#411](https://github.com/bitsentry-ai/desktop-ce/pull/411))
- **desktop:** Harden error-source secrets and api-key tool gating ([#412](https://github.com/bitsentry-ai/desktop-ce/pull/412))
- **incidents:** Keep the incident panel up when a poll returns no list ([#414](https://github.com/bitsentry-ai/desktop-ce/pull/414))
- **integrations:** Tell the engineer why an integration read failed ([#417](https://github.com/bitsentry-ai/desktop-ce/pull/417))
- **integrations:** Point the agent at itop canned response templates ([#419](https://github.com/bitsentry-ai/desktop-ce/pull/419))
- **incidents:** Find itop records by name and repropose closed tickets ([#418](https://github.com/bitsentry-ai/desktop-ce/pull/418))
- **desktop:** Rename runbook results to artifacts and show usage left ([#416](https://github.com/bitsentry-ai/desktop-ce/pull/416))
- **incidents:** Say whether an approved runbook proposal can run ([#420](https://github.com/bitsentry-ai/desktop-ce/pull/420))
- **components:** Keep status colour names out of the translation check ([#425](https://github.com/bitsentry-ai/desktop-ce/pull/425))
- **desktop:** Load every workspace package from source in the evals ([#428](https://github.com/bitsentry-ai/desktop-ce/pull/428))
- **components:** Ask before deletes and keep small screens uncovered ([#430](https://github.com/bitsentry-ai/desktop-ce/pull/430))
- **desktop:** Stop commands and free locks after a crash ([#432](https://github.com/bitsentry-ai/desktop-ce/pull/432))
- **runbooks:** Ask before the agent runs a runbook in safe tools ([#438](https://github.com/bitsentry-ai/desktop-ce/pull/438))
- **plugins:** Show damaged plugins and name what is wrong ([#434](https://github.com/bitsentry-ai/desktop-ce/pull/434))
- **security:** Keep secrets out of live output and logs ([#427](https://github.com/bitsentry-ai/desktop-ce/pull/427))
- **agents:** Say which agent path or provider key is wrong ([#435](https://github.com/bitsentry-ai/desktop-ce/pull/435))
- **runbooks:** Keep typed steps and say when a list fails to load ([#431](https://github.com/bitsentry-ai/desktop-ce/pull/431))
- **desktop:** Keep local data safe and show real run states ([#433](https://github.com/bitsentry-ai/desktop-ce/pull/433))
- **components:** Keep closed tours closed and translate missing texts ([#436](https://github.com/bitsentry-ai/desktop-ce/pull/436))
- **runbooks:** Encrypt saved logins and secret variables ([#437](https://github.com/bitsentry-ai/desktop-ce/pull/437))
- **runbooks:** Keep step cards on load and add steps with the mouse ([#442](https://github.com/bitsentry-ai/desktop-ce/pull/442))
- **cli:** Read a runbook right after its process was killed ([#443](https://github.com/bitsentry-ai/desktop-ce/pull/443))
- **runbooks:** Expose runbook ids in list and harden approval checks ([#445](https://github.com/bitsentry-ai/desktop-ce/pull/445))
- Keep stopped requests cancelled and save ai steps with new models ([#446](https://github.com/bitsentry-ai/desktop-ce/pull/446))
- Keep the ai step open when its model is unknown ([#447](https://github.com/bitsentry-ai/desktop-ce/pull/447))
- Block remote images in replies and http steps to internal hosts ([#448](https://github.com/bitsentry-ai/desktop-ce/pull/448))
- **incidents:** Show new ticket approvals in a hidden tab ([#453](https://github.com/bitsentry-ai/desktop-ce/pull/453))
- **models:** Offer only the models opencode still lists ([#452](https://github.com/bitsentry-ai/desktop-ce/pull/452))
- **ui:** Keep chat titles readable beside long status labels ([#454](https://github.com/bitsentry-ai/desktop-ce/pull/454))
- **desktop:** Lock the window to its own page and show proposals in full ([#449](https://github.com/bitsentry-ai/desktop-ce/pull/449))
- Let http steps reach localhost and short hostnames again ([#451](https://github.com/bitsentry-ai/desktop-ce/pull/451))
- **i18n:** Show dates in the chosen language ([#455](https://github.com/bitsentry-ai/desktop-ce/pull/455))
- **agents:** Stop google refusing gemini chats over a tool field ([#456](https://github.com/bitsentry-ai/desktop-ce/pull/456))
- **agents:** Hide ai provider replies and drop a deleted primary provider ([#457](https://github.com/bitsentry-ai/desktop-ce/pull/457))
- **incidents:** Show no card for a run lookup that failed ([#460](https://github.com/bitsentry-ai/desktop-ce/pull/460))
- **agents:** Show when a chat answer was cut off ([#459](https://github.com/bitsentry-ai/desktop-ce/pull/459))

### Faster

- **coding-agents:** Probe each agent once and slim the adapters ([#421](https://github.com/bitsentry-ai/desktop-ce/pull/421))
- **core:** Speed up the local database and drop the unused job runner ([#422](https://github.com/bitsentry-ai/desktop-ce/pull/422))
- **components:** Stop hidden polling and share the large screens ([#423](https://github.com/bitsentry-ai/desktop-ce/pull/423))
- **components:** Stop comparing the full run history on every key ([#426](https://github.com/bitsentry-ai/desktop-ce/pull/426))
- **desktop-cli:** Share one file write between saves made at once ([#429](https://github.com/bitsentry-ai/desktop-ce/pull/429))

## 0.9.12 - 2026-12-14

New models and WorkOS.

### Added

- **llm:** Catalog openrouter gpt-6.1 terra and gpt-6 luna ([#389](https://github.com/bitsentry-ai/desktop-ce/pull/389))
- **llm:** Add gpt-6.2-sol and limit direct openai to sol and luna ([#391](https://github.com/bitsentry-ai/desktop-ce/pull/391))
- **integrations:** Write any itop class through one connection ([#398](https://github.com/bitsentry-ai/desktop-ce/pull/398))
- **settings:** Accept typesafe as a dashboard provider key ([#400](https://github.com/bitsentry-ai/desktop-ce/pull/400))
- **chat:** Let a host show its own content inside a reply ([#401](https://github.com/bitsentry-ai/desktop-ce/pull/401))
- **plugins:** Add the workos management plugin ([#402](https://github.com/bitsentry-ai/desktop-ce/pull/402))
- **plugins:** Harden plugin host and bump plugin submodules ([#407](https://github.com/bitsentry-ai/desktop-ce/pull/407))

### Fixed

- **integrations:** Keep the add form closed while connections load ([#397](https://github.com/bitsentry-ai/desktop-ce/pull/397))
- **runbooks:** Expand globals in parameter default values ([#405](https://github.com/bitsentry-ai/desktop-ce/pull/405))
- **desktop:** Fix locale picker qa launcher unload and output notice ([#406](https://github.com/bitsentry-ai/desktop-ce/pull/406))

### Faster

- **desktop-ce:** Harden runbooks and optimize runtime and bundles ([#404](https://github.com/bitsentry-ai/desktop-ce/pull/404))

## 0.8.10 - 2026-12-03

Permissions and better citations.

### Added

- **components:** Disable approval and run controls without permission ([#187](https://github.com/bitsentry-ai/desktop-ce/pull/187))
- **components:** Edit integration action policies and gate restricted writes ([#189](https://github.com/bitsentry-ai/desktop-ce/pull/189))
- **core:** Add awaiting approval and skipped execution statuses ([#190](https://github.com/bitsentry-ai/desktop-ce/pull/190))
- **components:** Show runbooks read-only without write permission ([#377](https://github.com/bitsentry-ai/desktop-ce/pull/377))
- **ui:** Calmer incident chat data with draft-safe steps and grouped tours ([#379](https://github.com/bitsentry-ai/desktop-ce/pull/379))
- **chat:** Cite agent answers the way t3 code does ([#378](https://github.com/bitsentry-ai/desktop-ce/pull/378))

### Fixed

- **pnpm:** Apply the workspace overrides ([#381](https://github.com/bitsentry-ai/desktop-ce/pull/381))
- **chat:** Wait for an unfolded table to render before marking a quote ([#382](https://github.com/bitsentry-ai/desktop-ce/pull/382))
- **chat:** Highlight a quote in a visible row of a collapsed table in place ([#385](https://github.com/bitsentry-ai/desktop-ce/pull/385))
- **chat:** Treat a saved openrouter model list as authoritative ([#386](https://github.com/bitsentry-ai/desktop-ce/pull/386))

## 0.7.70 - 2026-11-21

New design.

### Added

- **ui:** Visual polish across the desktop app from the design review rounds ([#302](https://github.com/bitsentry-ai/desktop-ce/pull/302))
- **core:** Accept the openai-compatible llm provider key ([#188](https://github.com/bitsentry-ai/desktop-ce/pull/188))
- **ui:** Match detail titles to the list title size ([#303](https://github.com/bitsentry-ai/desktop-ce/pull/303))
- **ui:** Keep settings categories visible in narrow windows ([#304](https://github.com/bitsentry-ai/desktop-ce/pull/304))
- **ui:** Show run output summaries without cutting lines ([#305](https://github.com/bitsentry-ai/desktop-ce/pull/305))
- **ui:** Widen results output and put runbook toolbars on their own row ([#309](https://github.com/bitsentry-ai/desktop-ce/pull/309))
- **ui:** Balance results columns and outline runbook row actions ([#310](https://github.com/bitsentry-ai/desktop-ce/pull/310))
- **ui:** Let long runbook descriptions expand in the header ([#311](https://github.com/bitsentry-ai/desktop-ce/pull/311))
- **ui:** Widen the results summary and steps columns ([#312](https://github.com/bitsentry-ai/desktop-ce/pull/312))
- **ui:** Lead run output with a table of its records ([#314](https://github.com/bitsentry-ai/desktop-ce/pull/314))
- **ui:** Fold repeated structured output under the result ([#315](https://github.com/bitsentry-ai/desktop-ce/pull/315))
- **ui:** Show two-line titles in every sidebar row ([#316](https://github.com/bitsentry-ai/desktop-ce/pull/316))
- **ui:** Firm up sidebar and step title type ([#317](https://github.com/bitsentry-ai/desktop-ce/pull/317))
- **ui:** Bring chat accents into the brand palette and summarise json ([#320](https://github.com/bitsentry-ai/desktop-ce/pull/320))
- One runbook matcher for search and agents ([#321](https://github.com/bitsentry-ai/desktop-ce/pull/321))
- **ui:** Keep every status colour to neutrals green and red ([#322](https://github.com/bitsentry-ai/desktop-ce/pull/322))
- **ui:** Neutral severity and the pending question on resume ([#323](https://github.com/bitsentry-ai/desktop-ce/pull/323))
- **ui:** Table scroll shadows and an error icon for failed loads ([#325](https://github.com/bitsentry-ai/desktop-ce/pull/325))
- **ui:** Read replies at 15px and show previews only on live incidents ([#327](https://github.com/bitsentry-ai/desktop-ce/pull/327))
- **ui:** Darker green for small status text ([#328](https://github.com/bitsentry-ai/desktop-ce/pull/328))
- **ui:** Show only the recovery notice in a blocked composer ([#329](https://github.com/bitsentry-ai/desktop-ce/pull/329))
- **ui:** Readable labels for result tables and fields ([#330](https://github.com/bitsentry-ai/desktop-ce/pull/330))
- **ui:** Wrap result text and read state values as words ([#331](https://github.com/bitsentry-ai/desktop-ce/pull/331))
- **ui:** Bring back incident previews and a neutral pending row ([#332](https://github.com/bitsentry-ai/desktop-ce/pull/332))
- **ui:** Larger small text and a narrower steps column ([#334](https://github.com/bitsentry-ai/desktop-ce/pull/334))
- **ui:** Stalled replies replace the incident status in the header ([#336](https://github.com/bitsentry-ai/desktop-ce/pull/336))
- **ui:** Sticky first column on wide answer tables ([#337](https://github.com/bitsentry-ai/desktop-ce/pull/337))
- **ui:** Five recent items per sidebar section and plainer copy ([#338](https://github.com/bitsentry-ai/desktop-ce/pull/338))
- **ui:** Wider steps column and a clearer dark primary hover ([#339](https://github.com/bitsentry-ai/desktop-ce/pull/339))
- **ui:** Visible runbook row actions and a calmer light error red ([#340](https://github.com/bitsentry-ai/desktop-ce/pull/340))
- **ui:** A visible close button on every toast ([#341](https://github.com/bitsentry-ai/desktop-ce/pull/341))
- **ui:** Say why resume is unavailable while chat is blocked ([#342](https://github.com/bitsentry-ai/desktop-ce/pull/342))
- **ui:** Say chat is unavailable and lead with retry ([#343](https://github.com/bitsentry-ai/desktop-ce/pull/343))
- **ui:** Input focus rings that match the button focus ([#344](https://github.com/bitsentry-ai/desktop-ce/pull/344))
- **ui:** A green edge only on the selected artifact ([#345](https://github.com/bitsentry-ai/desktop-ce/pull/345))
- **ui:** A green empty state action and a lighter stalled panel ([#346](https://github.com/bitsentry-ai/desktop-ce/pull/346))
- **ui:** Show more at the end of the runbook description ([#347](https://github.com/bitsentry-ai/desktop-ce/pull/347))
- **ui:** Readable json in incident chat and artifacts ([#348](https://github.com/bitsentry-ai/desktop-ce/pull/348))
- **ui:** Four evidence fields first and show more on its own line ([#349](https://github.com/bitsentry-ai/desktop-ce/pull/349))
- **ui:** Field borders that read as controls ([#350](https://github.com/bitsentry-ai/desktop-ce/pull/350))
- **ui:** Aligned page header gutters and a disabled field surface ([#351](https://github.com/bitsentry-ai/desktop-ce/pull/351))
- **ui:** Artifact filters only for categories with items ([#352](https://github.com/bitsentry-ai/desktop-ce/pull/352))
- **ui:** Readable review notes on runbook proposals ([#353](https://github.com/bitsentry-ai/desktop-ce/pull/353))
- **ui:** Quiet completed rows and clearer table overflow ([#354](https://github.com/bitsentry-ai/desktop-ce/pull/354))
- **ui:** Even sidebar rows and no count beside a load error ([#355](https://github.com/bitsentry-ai/desktop-ce/pull/355))
- **ui:** Sentence case labels and plain review notes ([#356](https://github.com/bitsentry-ai/desktop-ce/pull/356))
- **ui:** Keep the settings label above the narrow picker ([#357](https://github.com/bitsentry-ai/desktop-ce/pull/357))
- **ui:** Reply previews back in sidebar incident rows ([#358](https://github.com/bitsentry-ai/desktop-ce/pull/358))
- **ui:** Expand wide tables in replies ([#359](https://github.com/bitsentry-ai/desktop-ce/pull/359))
- **ui:** Readable step labels and left-aligned dialog headers ([#360](https://github.com/bitsentry-ai/desktop-ce/pull/360))
- **ui:** Expand table control above wide tables ([#361](https://github.com/bitsentry-ai/desktop-ce/pull/361))
- **ui:** Shorter final output preview in results ([#362](https://github.com/bitsentry-ai/desktop-ce/pull/362))
- **ui:** A clean cut and line count in the output preview ([#363](https://github.com/bitsentry-ai/desktop-ce/pull/363))
- **ui:** Expandable output preview and larger toast close ([#364](https://github.com/bitsentry-ai/desktop-ce/pull/364))
- **ui:** Quiet new incident inside an incident ([#365](https://github.com/bitsentry-ai/desktop-ce/pull/365))
- **ui:** Readable runbook descriptions with show more below ([#366](https://github.com/bitsentry-ai/desktop-ce/pull/366))
- **ui:** Readable reply measure and a bolder selected row ([#367](https://github.com/bitsentry-ai/desktop-ce/pull/367))
- **ui:** Sixteen pixel field values on narrow screens ([#368](https://github.com/bitsentry-ai/desktop-ce/pull/368))
- **ui:** Sixteen pixel runbook gutters on phones ([#369](https://github.com/bitsentry-ai/desktop-ce/pull/369))
- **ui:** Step progress on the narrow results steps tab ([#370](https://github.com/bitsentry-ai/desktop-ce/pull/370))
- **ui:** Lead evaluation cards with their verdict ([#371](https://github.com/bitsentry-ai/desktop-ce/pull/371))
- **ui:** Connection addresses without the web scheme ([#372](https://github.com/bitsentry-ai/desktop-ce/pull/372))
- **ui:** Incident status beside a stalled reply ([#373](https://github.com/bitsentry-ai/desktop-ce/pull/373))
- **ui:** Stalled reply ahead of the incident status ([#374](https://github.com/bitsentry-ai/desktop-ce/pull/374))
- **ui:** Outlined expand table button ([#375](https://github.com/bitsentry-ai/desktop-ce/pull/375))

### Fixed

- **ui:** Use the settings section select below 900px ([#306](https://github.com/bitsentry-ai/desktop-ce/pull/306))
- **ui:** Keep command k for search and calm dialogs and selection ([#318](https://github.com/bitsentry-ai/desktop-ce/pull/318))
- **ui:** Space stacked dialog buttons on narrow screens ([#319](https://github.com/bitsentry-ai/desktop-ce/pull/319))

### Faster

- **components:** Let the react compiler cover four desktop files ([#324](https://github.com/bitsentry-ai/desktop-ce/pull/324))
- **components:** Let the react compiler cover the runbook action list ([#326](https://github.com/bitsentry-ai/desktop-ce/pull/326))

## 0.6.16 - 2026-11-17

Message queue, steering and citations.

### Added

- **integrations:** Share one integrations page and give desktop its own route ([#243](https://github.com/bitsentry-ai/desktop-ce/pull/243))
- **incidents:** Show run status in the sidebar ([#200](https://github.com/bitsentry-ai/desktop-ce/pull/200))
- **chat:** Queue and steer messages while the agent runs ([#197](https://github.com/bitsentry-ai/desktop-ce/pull/197))
- **chat:** Show agent turns as a tool-call timeline ([#198](https://github.com/bitsentry-ai/desktop-ce/pull/198))
- **chat:** Cite parts of agent answers ([#199](https://github.com/bitsentry-ai/desktop-ce/pull/199))
- **chat:** Steer codex and claude code turns ([#202](https://github.com/bitsentry-ai/desktop-ce/pull/202))
- **chat:** Keep the message queue across app restarts ([#203](https://github.com/bitsentry-ai/desktop-ce/pull/203))

### Fixed

- **chat:** Stop refreshing proposals on every streamed update ([#245](https://github.com/bitsentry-ai/desktop-ce/pull/245))
- **runtime:** Hold queued messages after cancelled responses ([#247](https://github.com/bitsentry-ai/desktop-ce/pull/247))
- **cli:** Accept startup metadata after worker exit ([#249](https://github.com/bitsentry-ai/desktop-ce/pull/249))
- **cli:** Report local host request failure context ([#250](https://github.com/bitsentry-ai/desktop-ce/pull/250))
- **chat:** Show a turn cut off by an app close as interrupted ([#254](https://github.com/bitsentry-ai/desktop-ce/pull/254))
- **desktop:** Write packaged logs to the product log folder ([#251](https://github.com/bitsentry-ai/desktop-ce/pull/251))
- **desktop:** Keep the compile cache inside the chosen user data folder ([#255](https://github.com/bitsentry-ai/desktop-ce/pull/255))
- **runbooks:** Keep draft actions when a title save lands ([#253](https://github.com/bitsentry-ai/desktop-ce/pull/253))

### Faster

- **desktop:** Apply the t3 code performance findings ([#246](https://github.com/bitsentry-ai/desktop-ce/pull/246))
- **coding-agents:** Reuse one opencode server per incident across turns ([#248](https://github.com/bitsentry-ai/desktop-ce/pull/248))

## 0.5.44 - 2026-11-13

Customer reports and CVE fixes in chat.

### Added

- **chat:** Keep customer report provenance in itop tickets ([#182](https://github.com/bitsentry-ai/desktop-ce/pull/182))
- **chat:** Align customer report panel with dashboard forms ([#183](https://github.com/bitsentry-ai/desktop-ce/pull/183))
- **chat:** Review held external ticket creations ([#185](https://github.com/bitsentry-ai/desktop-ce/pull/185))
- **chat:** Track itop l1 and l2 response deadlines ([#186](https://github.com/bitsentry-ai/desktop-ce/pull/186))
- **chat:** Collect customer reports through chat questions ([#191](https://github.com/bitsentry-ai/desktop-ce/pull/191))

### Fixed

- **chat:** Record customer report channel as itop ticket origin ([#184](https://github.com/bitsentry-ai/desktop-ce/pull/184))
- **chat:** Keep data review requests out of customer reports ([#195](https://github.com/bitsentry-ai/desktop-ce/pull/195))
- **runbooks:** Let wazuh record lookups name cve findings ([#204](https://github.com/bitsentry-ai/desktop-ce/pull/204))
- **core:** Never signal process group -1 from local process termination ([#225](https://github.com/bitsentry-ai/desktop-ce/pull/225))
- **incidents:** Keep full chat history across saves and restarts ([#207](https://github.com/bitsentry-ai/desktop-ce/pull/207))

### Faster

- **desktop:** Cut boot and ipc database work ([#208](https://github.com/bitsentry-ai/desktop-ce/pull/208))
- **chat:** Coalesce streaming updates and send only the changed message ([#209](https://github.com/bitsentry-ai/desktop-ce/pull/209))
- **chat:** Keep message rows and drafts from re-rendering the page ([#211](https://github.com/bitsentry-ai/desktop-ce/pull/211))
- **incidents:** Persist agent messages in main and save one thread at a time ([#212](https://github.com/bitsentry-ai/desktop-ce/pull/212))
- **incidents:** Share the incident list through a store ([#213](https://github.com/bitsentry-ai/desktop-ce/pull/213))
- **desktop:** Compile the renderer with the react compiler ([#214](https://github.com/bitsentry-ai/desktop-ce/pull/214))
- **chat:** Virtualize the incident message list ([#215](https://github.com/bitsentry-ai/desktop-ce/pull/215))

## 0.4.13 - 2026-10-14

Incident artifacts and local storage.

### Added

- **plugins:** Validate versioned persistence contracts ([#151](https://github.com/bitsentry-ai/desktop-ce/pull/151))
- **storage:** Add generic sqlite integration persistence ([#152](https://github.com/bitsentry-ai/desktop-ce/pull/152))
- **llm:** Show gpt-6 models in the openai picker ([#171](https://github.com/bitsentry-ai/desktop-ce/pull/171))
- **investigation:** Add the incident artifacts panel ([#172](https://github.com/bitsentry-ai/desktop-ce/pull/172))
- **plugins:** Integrate generic connection contracts ([#154](https://github.com/bitsentry-ai/desktop-ce/pull/154))
- Move integration runtime state into sqlite ([#174](https://github.com/bitsentry-ai/desktop-ce/pull/174))
- Reuse dashboard credential runtime contracts ([#175](https://github.com/bitsentry-ai/desktop-ce/pull/175))

### Fixed

- **investigation:** Let runbook results flow in the artifacts panel ([#173](https://github.com/bitsentry-ai/desktop-ce/pull/173))
- **runbooks:** Preserve literal docker template fields ([#176](https://github.com/bitsentry-ai/desktop-ce/pull/176))
- **chat:** Validate packaging and retain active write leases ([#148](https://github.com/bitsentry-ai/desktop-ce/pull/148))
- **runbooks:** Keep go template keywords literal ([#181](https://github.com/bitsentry-ai/desktop-ce/pull/181))

## 0.3.20 - 2026-10-03

Tickets and knowledge in chat.

### Added

- **chat:** Add named integration connections ([#138](https://github.com/bitsentry-ai/desktop-ce/pull/138))
- **chat:** Add direct ticket and knowledge tools ([#139](https://github.com/bitsentry-ai/desktop-ce/pull/139))
- **chat:** Add mapped itop ticket operations ([#140](https://github.com/bitsentry-ai/desktop-ce/pull/140))
- **chat:** Require approval for integration writes ([#141](https://github.com/bitsentry-ai/desktop-ce/pull/141))
- **chat:** Show integration approvals as a readable summary ([#162](https://github.com/bitsentry-ai/desktop-ce/pull/162))
- **chat:** Persist linked conversation resources ([#142](https://github.com/bitsentry-ai/desktop-ce/pull/142))
- **chat:** Connect knowledge to reviewed runbooks ([#144](https://github.com/bitsentry-ai/desktop-ce/pull/144))
- **chat:** Redesign linked resource cards and execution review ([#167](https://github.com/bitsentry-ai/desktop-ce/pull/167))
- **chat:** Define custom timer adapter interface ([#145](https://github.com/bitsentry-ai/desktop-ce/pull/145))
- **chat:** Move linked sources and ticket actions into a right rail ([#168](https://github.com/bitsentry-ai/desktop-ce/pull/168))
- **chat:** Add an inline searchable saved runbook picker ([#169](https://github.com/bitsentry-ai/desktop-ce/pull/169))
- **chat:** Add webhook delivery recovery to the integrations rail ([#146](https://github.com/bitsentry-ai/desktop-ce/pull/146))
- **chat:** Recover failed reads and refresh stale linked resources ([#147](https://github.com/bitsentry-ai/desktop-ce/pull/147))

### Fixed

- **chat:** Refuse generic itop writes on mapped ticket classes ([#161](https://github.com/bitsentry-ai/desktop-ce/pull/161))
- **chat:** Keep an approval refusal visible on its card ([#163](https://github.com/bitsentry-ai/desktop-ce/pull/163))
- **chat:** Resolve ticket references from linked resources ([#164](https://github.com/bitsentry-ai/desktop-ce/pull/164))
- **chat:** Block recovery during an active write ([#143](https://github.com/bitsentry-ai/desktop-ce/pull/143))
- **chat:** Search only solved tickets when citing earlier solutions ([#166](https://github.com/bitsentry-ai/desktop-ce/pull/166))
- **chat:** Package plugins with tests and enforce approval-time checks ([#170](https://github.com/bitsentry-ai/desktop-ce/pull/170))
- **security:** Encrypt desktop plugin credential profiles ([#149](https://github.com/bitsentry-ai/desktop-ce/pull/149))
- **storage:** Coordinate encrypted profiles across processes ([#150](https://github.com/bitsentry-ai/desktop-ce/pull/150))

## 0.2.49 - 2026-09-28

Linux CVE fixes and artifact history.

### Added

- **coding-agents:** Migrate host mcp to stateless 2026-07-28 ([#89](https://github.com/bitsentry-ai/desktop-ce/pull/89))
- **plugins:** Add linux cve remediation gate ([#98](https://github.com/bitsentry-ai/desktop-ce/pull/98))
- **llm:** Freeze desktop api providers ([#109](https://github.com/bitsentry-ai/desktop-ce/pull/109))
- **desktop:** Add runbook artifact version history ([#115](https://github.com/bitsentry-ai/desktop-ce/pull/115))
- Add linux cve remediation plugin ([#130](https://github.com/bitsentry-ai/desktop-ce/pull/130))

### Fixed

- **coding-agents:** Harden stateless mcp host ([#90](https://github.com/bitsentry-ai/desktop-ce/pull/90))
- **core:** Publish plugin enum values in schemas
- Close qa-304 p0 agent runtime regressions ([#92](https://github.com/bitsentry-ai/desktop-ce/pull/92))
- Enforce safe tools and parse opencode models ([#94](https://github.com/bitsentry-ai/desktop-ce/pull/94))
- **desktop:** Stabilize model selection and tool round trips ([#95](https://github.com/bitsentry-ai/desktop-ce/pull/95))
- **runbooks:** Anchor action connectors to sortable elements ([#99](https://github.com/bitsentry-ai/desktop-ce/pull/99))
- **contracts:** Persist incident tool context ([#100](https://github.com/bitsentry-ai/desktop-ce/pull/100))
- **chat:** Support csv attachments ([#101](https://github.com/bitsentry-ai/desktop-ce/pull/101))
- **chat:** Refine csv attachment chip layout
- Omit empty plugin auth metadata ([#102](https://github.com/bitsentry-ai/desktop-ce/pull/102))
- **desktop:** Align model settings and plugin coverage ([#103](https://github.com/bitsentry-ai/desktop-ce/pull/103))
- **plugins:** Update linux cve plugin pointer ([#104](https://github.com/bitsentry-ai/desktop-ce/pull/104))
- **runbooks:** Canonicalize model ids ([#106](https://github.com/bitsentry-ai/desktop-ce/pull/106))
- **runbooks:** Reject unknown template placeholders ([#107](https://github.com/bitsentry-ai/desktop-ce/pull/107))
- **core:** Preserve csv source binding
- **incidents:** Show structured runbook output ([#108](https://github.com/bitsentry-ai/desktop-ce/pull/108))
- Enforce cve plugin guard ([#110](https://github.com/bitsentry-ai/desktop-ce/pull/110))
- **desktop:** Secure error-source credentials ([#105](https://github.com/bitsentry-ai/desktop-ce/pull/105))
- **core:** Normalize runbook step output placeholders ([#111](https://github.com/bitsentry-ai/desktop-ce/pull/111))
- **desktop:** Report model switch state ([#112](https://github.com/bitsentry-ai/desktop-ce/pull/112))
- Show real draft revision diffs ([#116](https://github.com/bitsentry-ai/desktop-ce/pull/116))
- **chat:** Show sandbox context usage in hover card ([#117](https://github.com/bitsentry-ai/desktop-ce/pull/117))
- **incidents:** Sync web archive cache ([#118](https://github.com/bitsentry-ai/desktop-ce/pull/118))
- **desktop:** Show cloud model context limits ([#119](https://github.com/bitsentry-ai/desktop-ce/pull/119))
- **desktop:** Align groq context model ids ([#120](https://github.com/bitsentry-ai/desktop-ce/pull/120))
- **ce:** Allow edits after approval ([#121](https://github.com/bitsentry-ai/desktop-ce/pull/121))
- **components:** Close nav accordion in one click ([#122](https://github.com/bitsentry-ai/desktop-ce/pull/122))
- **components:** Keep actual usage on the context ring ([#124](https://github.com/bitsentry-ai/desktop-ce/pull/124))
- **components:** Wrap long text in the user chat bubble ([#125](https://github.com/bitsentry-ai/desktop-ce/pull/125))
- **desktop:** Stabilize execution jobs and editor state ([#126](https://github.com/bitsentry-ai/desktop-ce/pull/126))
- **runbooks:** Allow editing saved runbooks after approval
- **components:** Support optional collapsed json blocks ([#127](https://github.com/bitsentry-ai/desktop-ce/pull/127))
- Support text attachments and markdown tables ([#131](https://github.com/bitsentry-ai/desktop-ce/pull/131))
- **wazuh:** Support vulnerability state indexes ([#132](https://github.com/bitsentry-ai/desktop-ce/pull/132))
- **plugins:** Update remediation sudo support ([#133](https://github.com/bitsentry-ai/desktop-ce/pull/133))
- Resolve audited react hook warnings ([#134](https://github.com/bitsentry-ai/desktop-ce/pull/134))
- **security:** Patch tar and update node toolchain ([#155](https://github.com/bitsentry-ai/desktop-ce/pull/155))
- **chat:** Allow conversations without saved runbooks ([#137](https://github.com/bitsentry-ai/desktop-ce/pull/137))

## 0.1.83 - 2026-08-08

First app, runbooks and plugins.

### Added

- Initial commit
- **i18n:** Add evidence verification diagnosis labels
- **desktop:** Refresh agent cli model catalogs ([#2](https://github.com/bitsentry-ai/desktop-ce/pull/2))
- **dogfood:** Sync real telemetry sources ([#14](https://github.com/bitsentry-ai/desktop-ce/pull/14))
- **i18n:** Add dashboard installed-plugins panel keys
- **navigation:** Refresh desktop navigation
- **settings:** Add general setting descriptions
- **navigation:** Remove profile help link
- **profile:** Add profile navigation details
- **i18n:** Add change action label
- **plugins:** Publish artifacts via github release ([#21](https://github.com/bitsentry-ai/desktop-ce/pull/21))
- **plugins:** Update catalog and source configuration
- **runbooks:** Stabilize incident runbook gateway ([#44](https://github.com/bitsentry-ai/desktop-ce/pull/44))
- **agent:** Migrate host tools to mcp ([#47](https://github.com/bitsentry-ai/desktop-ce/pull/47))
- **runbooks:** Add supervised authoring approvals ([#57](https://github.com/bitsentry-ai/desktop-ce/pull/57))
- Rename desktop to bitsentry desktop
- **runbooks:** Add plugin discovery and risk labels ([#82](https://github.com/bitsentry-ai/desktop-ce/pull/82))

### Fixed

- Sync pnpm lockfile
- **i18n:** Add workos auth locale keys
- **i18n:** Localize resolution label rename
- **core:** Support esm plugin runtime loading ([#16](https://github.com/bitsentry-ai/desktop-ce/pull/16))
- **components:** Prevent structured output table from clipping on the right ([#17](https://github.com/bitsentry-ai/desktop-ce/pull/17))
- **components:** Prevent structured output value overflow ([#18](https://github.com/bitsentry-ai/desktop-ce/pull/18))
- **plugins:** Handle catalog loading errors
- **i18n:** Label toast dismiss action ([#20](https://github.com/bitsentry-ai/desktop-ce/pull/20))
- **runbooks:** Preserve connectors while reordering actions
- **plugins:** Keep source dialogs scrollable ([#24](https://github.com/bitsentry-ai/desktop-ce/pull/24))
- **runbooks:** Align desktop action list width ([#27](https://github.com/bitsentry-ai/desktop-ce/pull/27))
- **i18n:** Translate runbook plugin labels ([#28](https://github.com/bitsentry-ai/desktop-ce/pull/28))
- **i18n:** Update translations for plugin structured fields help text
- **core:** Preserve worker plugin context fields ([#29](https://github.com/bitsentry-ai/desktop-ce/pull/29))
- **i18n:** Add localization for leave blank message
- **results:** Compact structured output whitespace ([#35](https://github.com/bitsentry-ai/desktop-ce/pull/35))
- **incident:** Stabilize local tool calls and copy behavior ([#36](https://github.com/bitsentry-ai/desktop-ce/pull/36))
- **coding-agents:** Surface opencode error diagnostics ([#37](https://github.com/bitsentry-ai/desktop-ce/pull/37))
- **incident:** Project runbook results for agent context ([#39](https://github.com/bitsentry-ai/desktop-ce/pull/39))
- **coding-agents:** Recover from foreign haiku tool markup ([#40](https://github.com/bitsentry-ai/desktop-ce/pull/40))
- **coding-agents:** Resolve node esm imports ([#42](https://github.com/bitsentry-ai/desktop-ce/pull/42))
- **coding-agents:** Honor codex app-server model errors
- **runbooks:** Route actions through default local provider
- **runbooks:** Preserve authoritative execution snapshots
- **results:** Mirror authoritative execution status
- **runbooks:** Resolve local provider from action model
- **desktop-ce:** Use real claude mcp host tools ([#48](https://github.com/bitsentry-ai/desktop-ce/pull/48))
- **desktop-ce:** Align incident codex model sync ([#49](https://github.com/bitsentry-ai/desktop-ce/pull/49))
- **desktop:** Align claude model catalog availability ([#50](https://github.com/bitsentry-ai/desktop-ce/pull/50))
- **cli:** Reclaim stale host startup locks
- **github:** Page past pull requests for issue queries ([#52](https://github.com/bitsentry-ai/desktop-ce/pull/52))
- **codex:** Disable spark reasoning summaries ([#58](https://github.com/bitsentry-ai/desktop-ce/pull/58))
- **cli:** Make host ownership lock transitions atomic ([#61](https://github.com/bitsentry-ai/desktop-ce/pull/61))
- **agents:** Prioritize codex primary agent ([#60](https://github.com/bitsentry-ai/desktop-ce/pull/60))
- **coding-agents:** Detect logged-out cursor sessions ([#56](https://github.com/bitsentry-ai/desktop-ce/pull/56))
- **chat:** Keep waiting indicator during tool follow-up ([#66](https://github.com/bitsentry-ai/desktop-ce/pull/66))
- **chat:** Move markdown copy action below response ([#68](https://github.com/bitsentry-ai/desktop-ce/pull/68))
- **components:** Align desktop runbook action styling
- **updater:** Isolate ce and pro release feeds
- **composer:** Add cli effort fallback ([#73](https://github.com/bitsentry-ai/desktop-ce/pull/73))
- **cursor:** Unify cursor model ids ([#74](https://github.com/bitsentry-ai/desktop-ce/pull/74))
- **i18n:** Translate cli effort labels ([#75](https://github.com/bitsentry-ai/desktop-ce/pull/75))
- **desktop:** Seed derived effort defaults ([#76](https://github.com/bitsentry-ai/desktop-ce/pull/76))
- **llm:** Cover cli catalog effort metadata ([#77](https://github.com/bitsentry-ai/desktop-ce/pull/77))
- Wire anthropic effort into api payload ([#79](https://github.com/bitsentry-ai/desktop-ce/pull/79))
- **api:** Emit reasoning effort for routed providers ([#80](https://github.com/bitsentry-ai/desktop-ce/pull/80))
- **desktop-ce:** Slim incident prompts and isolate provider sessions ([#70](https://github.com/bitsentry-ai/desktop-ce/pull/70))
- **gemini:** Sanitize function schemas ([#81](https://github.com/bitsentry-ai/desktop-ce/pull/81))
- **runbooks:** Stop action reorder from discarding unsaved edit ([#83](https://github.com/bitsentry-ai/desktop-ce/pull/83))
- **ui:** Format host tool validation errors
- **runbooks:** Improve session handling for proposal actions
- **runbooks:** Validate plugin auth contracts ([#84](https://github.com/bitsentry-ai/desktop-ce/pull/84))
