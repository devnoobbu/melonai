# Melon QA — User Manual 🍉

**A step-by-step guide for people who have never used Melon QA.**

---

## Document control

| Field | Value |
|---|---|
| Document | Melon QA User Manual |
| Document version | 1.2 |
| For system version | Melon QA 1.0.0 |
| Date | 2026-12-18 |
| Status | Released |
| Technical guide | [../TECHNICAL.md](../TECHNICAL.md) |

### Version history

| Version | Date | Written by | What changed |
|---|---|---|---|
| 1.0 | 2026-12-18 | Melon QA team | First version: every screen, with screenshots |
| 1.1 | 2026-12-18 | Melon QA team | New **🚀 Start testing** form (section 5.2) |
| 1.2 | 2026-12-18 | Melon QA team | **🚀 Start testing** stays available and asks to confirm when the project is already being tested; a second website is kept next to the first one (sections 5.2 and 10.1). Five ready-made groups in every project (section 6.4) |

> **How to update this manual:** when the system changes, change the steps and the pictures, add a new row in the table above, and raise the version (1.0 → 1.1 for a small change, 2.0 for a big one). Save the manual in git together with the change.

---

## Contents

1. [What is Melon QA?](#1-what-is-melon-qa)
2. [Words you will see](#2-words-you-will-see)
3. [Opening Melon QA](#3-opening-melon-qa)
4. [Looking around the screen](#4-looking-around-the-screen)
5. [Projects](#5-projects)
6. [Test cases](#6-test-cases)
7. [Running tests](#7-running-tests)
8. [Bugs & Blocked](#8-bugs--blocked)
9. [Reports and user stories](#9-reports-and-user-stories)
10. [Project: test data and knowledge](#10-project-test-data-and-knowledge)
11. [Melon Chat (the AI helper)](#11-melon-chat-the-ai-helper)
12. [Settings, Trash and Shell](#12-settings-trash-and-shell)
13. [AI Integration](#13-ai-integration)
14. [Exporting files](#14-exporting-files)
15. [If something goes wrong](#15-if-something-goes-wrong)
16. [Quick cheat sheet](#16-quick-cheat-sheet)

---

## 1. What is Melon QA?

Imagine you built a toy, and you want to check that every part of it works: the wheels turn, the lights blink, the door opens.
You write a little list: *"Check the wheels turn"*, *"Check the lights blink"*… and then you tick each one ✅ or cross it ❌.

**Melon QA is that list, for computer programs.** It helps you:

- ✍️ **Write** what to check (these are called *test cases*).
- ▶️ **Run** the checks — a robot can click through the program for you.
- 🐞 **Remember** what broke (bugs) and what could not be checked (blocked).
- 📊 **Make reports** to show your team.
- 🍉 **Ask Melon Chat**, a friendly AI helper, to explain things or do work for you.

Everything stays on **your own computer**.

---

## 2. Words you will see

| Word | What it means (simple) |
|---|---|
| **Project** | One program you are checking. Each project has its own box of everything. |
| **Test case** | One thing to check, like *"Sign in with a good password"*. It has an ID like `TC-001`. |
| **Run** | One time the robot does the checks. |
| **Passed** 🟢 | The check worked. |
| **Failed** 🔴 | The check found a problem. That is a **bug**. |
| **Blocked** 🟠 | The check could not be done (for example, a needed account is missing). Blocked is **not** passed. |
| **Not executed** ⚪ | Nobody checked it yet. |
| **Automated** | The robot knows how to do this check by itself. |
| **Not Automated** | A person has to check it by hand. |
| **Flaky** 🌀 | A check that passes, then fails, then passes… it cannot make up its mind. |
| **Module** | A part of the program, like "Login" or "Cart". |
| **User story** | A short wish from the customer, like *"As a shopper I want a cart so I can buy things"*. It has a code like `SHOP-2`. |
| **Regression** | Checking old things again to make sure new changes did not break them. |
| **E2E** | "End to end": a long journey through many parts, start to finish. |
| **Sanity** | A quick check after a new version is put online. |
| **Access (UAM)** | Checking that each kind of user can only see what they are allowed to see. |

---

## 3. Opening Melon QA

Someone on your team installs Melon QA once (see [TECHNICAL.md](../TECHNICAL.md)). After that, every day:

**Step 1.** Open **PowerShell** (press the Windows key, type `PowerShell`, press Enter).

**Step 2.** Go to the Melon QA folder and start it. Type this and press Enter:

```powershell
cd F:\system\melon-qa
```

```powershell
npm run platform
```

**Step 3.** Wait until the words stop moving (about 10 seconds). **Do not close this window** — closing it turns Melon QA off.

**Step 4.** Open your web browser (Chrome or Edge) and type this address at the top:

```
http://localhost:3001
```

**Step 5.** Press Enter. You will see Melon QA. 🎉

> 💡 **Very first time?** Melon QA shows two steps: **Step 1 · Connect Claude Code or Codex** (the AI login — ask the person who installed it) and **Step 2 · Create your first project**. See [section 5](#5-projects).

---

## 4. Looking around the screen

![The main screen](images/01-home-test-cases.png)

The screen has four parts. Let's look at them one by one:

| # | Part | Where | What it does |
|---|---|---|---|
| 1 | **Projects menu** | Left side | Lists your projects. Click one to open it. **AI Integration** is at the bottom. |
| 2 | **Top buttons** | Top right | **🚀 Start testing**, **▶ Run all automated**, **Show browser**, **⬆ Import test cases**, **⬇ Export results** |
| 3 | **Score cards** | Big boxes at the top | How many test cases, how many automated, passing, failing, blocked, flaky, and how many runs |
| 4 | **Tabs** | The row of words in the middle | **Test cases**, **Runs**, **Bugs & Blocked**, **Reports**, **Project**, **Melon Chat**, and **⚙** (Settings) at the far right |

**How to use tabs:** click a tab word. It turns yellow. Some tabs have small round buttons below them (called *chips*) to choose a smaller page. For example, **Runs** has *SIT runs*, *Regression*, *E2E*, *Sanity* and *Access*.

**The little melon 🍉** at the bottom right is a mini Melon Chat. Click it to ask a question without leaving the page.

**Hide the projects menu:** click **«** at the top of the menu. Click **»** to bring it back.

---

## 5. Projects

A project is **one program you check**. Every project has its own test cases, runs, bugs, settings and chats. They never mix.

### 5.1 Make a new project

![New project form](images/19-new-project.png)

1. In the left menu, click **＋ New project**.
2. In **Project name**, type a name. Example: `Customer Portal`.
3. In **What it tests (optional)**, write a short sentence. Example: `Web shop with SSO login`.
4. Click **Create project**.
5. Your new project opens. It is empty — that is normal.

> 👉 **Next thing to do:** click **🚀 Start testing** ([5.2](#52-start-testing-the-easy-way)). Or do it by hand: go to **Project → Test data** and add the web address of the program and the test account ([section 10](#10-project-test-data-and-knowledge)). Without that, the robot does not know where to go.

### 5.2 Start testing (the easy way)

Not sure what to type in the chat? Use this form. It works best **the first time you test a project**.

1. Click **🚀 Start testing** at the top right.
2. Type the **Website URL**. Example: `https://uat.example.com`.
3. Type the **Username** and **Password** of a test account. Leave both empty if the website has no login.
4. Optional: write **Notes / remarks**. Example: `Focus on the checkout`.
5. Optional: add your documents (BRD, specs, user stories).
6. Click **🚀 Start testing**.

A new Melon Chat opens and shows the progress. The AI reads your documents, explores the website, writes the test cases, automates them and runs them. With no documents, it works from your notes and the website. If an approval card appears, answer it so the AI can go on ([11.2](#112-approval-cards-)).

Your information is kept in the normal places: the website and login in **Project → Test data**, the documents in **Project → Knowledge**. Change them there later.

> ⚠️ **Already testing a website in this project?** Melon QA asks you to confirm before it starts, so two different systems do not get mixed up by accident.
>
> - **Same system, another address** (for example a shop page and an admin page): click **Same system, continue**. The new address is added to **Project → Test data**. The first website and its login stay as they are.
> - **A different system:** click **Cancel** and make a new project for it ([5.1](#51-make-a-new-project)).

### 5.3 Switch project

Click the project's name in the left menu. That's it.

### 5.4 Delete a project ⚠️

1. Open the project.
2. Click **× Delete project** in the left menu.
3. Type the project's name exactly to prove you are sure.
4. Click **Delete project**.

![The delete box](images/21-delete-project.png)

> ⚠️ This throws away **everything** in the project and **cannot be undone**.

---

## 6. Test cases

Click the **Test cases** tab. You see a table with all your checks.

![Test cases list](images/01-home-test-cases.png)

**What each column means:**

- **ID** – the name tag, like `TC-001`.
- **Module / Feature** – which part of the program.
- **Test case** – what you check. Blue labels (like `Sprint 1`) are *groups*.
- **Priority** – High, Medium or Low.
- **Last result** – Passed, Failed, Blocked, Not executed, or Not Automated.
- **Last run** – when it was last checked.
- 🔓 / 🔒 – lock. A locked case is skipped in runs.

### 6.1 Find a test case

- Click the 🔍 magnifier and type words or an ID.
- Use the drop-down boxes: **All modules**, **All stories**, **All results**, **All groups** to show only some cases.
- Click the coloured buttons **Passed 2**, **Failed 1**, … to show only those.

### 6.2 Write a new test case

![New test case form](images/03-new-test-case.png)

1. Click **＋ New test case**.
2. A panel opens on the right. Fill in:
   - **Test case name** \* (must fill) – e.g. `Sign in with a valid account`
   - **Module** \* (must fill) – e.g. `Login`
   - **Feature / sub-module** – e.g. `Sign in`
   - **Priority** – High, Medium or Low
   - **Pre-conditions** – what must be true before starting, e.g. `The user has an account`
   - **Test steps** – one step per line:
     ```
     1. Open the login page
     2. Type the username
     3. Type the password
     4. Click Sign in
     ```
   - **Expected result** – what should happen, e.g. `The home page opens`
   - **Requirement IDs** – the user story code, e.g. `SHOP-1`
3. Click **Add test case**.
4. It gets the next free ID (e.g. `TC-007`) automatically.

### 6.3 Look at one test case

Click any row. A panel opens on the right:

![One test case opened](images/02-test-case-drawer.png)

Here you can:

| Button / place | What it does |
|---|---|
| **🔒 Lock** | Keep this case out of all runs. Click again to unlock. |
| **✏ Edit** | Change the name, steps, expected result… You must write a **reason**. Every change is remembered. |
| **🗑 Delete** | Move the case to the Trash. You must write a reason. You can get it back later ([section 12.2](#122-trash--getting-things-back)). |
| **Test case result & comment** | Set the result **by hand**: choose Passed / Failed / Blocked, write a comment, click **Save**. |
| **Back to Not executed** | Clear the result (a comment is needed). |
| **Case history** | A diary of everything that happened to this case. Type a note and click **Add note** to add your own line. Notes can never be erased. |
| **▶** (only for automated cases) | Run just this one check. |

Click **✕** at the top right to close the panel.

### 6.4 Groups (like folders with labels)

![Groups](images/04-groups.png)

Groups help you collect cases, like `Sprint 1` or `Smoke`.

Every project already has five groups. They start empty, and you choose which cases go in them:

| Group | Put here… |
|---|---|
| **Regression** | Old things to check again after a change. **▶ Run regression suite** runs this group ([7.3](#73-regression)). |
| **Happy Path** | The normal way, when everything goes right. |
| **Performance** | Is it fast enough? |
| **Security** | Sign in, permissions and keeping data safe. |
| **Edge** | Unusual things: empty boxes, very long text, the biggest and smallest numbers. |

You can rename or delete them. Keep the name **Regression**, because the regression suite uses it.

**To put cases in a group:**

1. Tick the box ☑ in front of the cases you want.
2. Click **🏷 Groups (3)**.
3. Type a new group name and create it, or pick an existing group.
4. Add the ticked cases to it.
5. Now pick that group in **All groups** to see only those cases.

### 6.5 Import test cases from Excel

1. Click **⬆ Import test cases** (top right).
2. Pick an Excel file with a sheet called **Test Case** (same layout as the exported sheet).
3. Melon QA shows what it will add. It **only adds new IDs**; it never overwrites a case you already have.
4. Confirm.

---

## 7. Running tests

### 7.1 Start a run

1. Go to **Test cases**.
2. Choose what to run:
   - Nothing ticked → the big yellow button says **▶ Run all automated**.
   - Some cases ticked → it says **▶ Run selected (N)**.
   - A module chosen in **All modules** → **▶ Run module: Login**.
   - A story chosen in **All stories** → **▶ Run story: SHOP-1**.
3. Want to watch the robot? Tick **Show browser** first.
4. Click the yellow button.
5. Wait. The button says **Running…**. Results fill in by themselves.

> 💡 Only **one run at a time** for the whole computer. If another project is running, wait for it to finish.

### 7.2 See past runs (SIT runs)

![SIT runs](images/06-sit-runs.png)

1. Click **Runs**, then the chip **SIT runs**.
2. Each row is one run: number, when, how many passed / failed / blocked.
3. Click a row to see details: every case, the error, and a **screenshot** of what went wrong.
4. **↻** reruns only the failed and blocked cases inside the same run.
5. A **✦** means the AI is reviewing (or reviewed) this run's failures.

### 7.3 Regression

![Regression](images/07-regression.png)

Regression = "check the old things again". Its results are kept **apart** from normal (SIT) results.

1. Click **Runs** → **↺ Regression**.
2. Click **▶ Run regression suite** (the cases in the Regression group) or **▶ All automated as regression**.
3. Click a case to see its regression history, add a note, link a Jira ticket, or set the result by hand.

### 7.4 E2E (long journeys)

![E2E](images/08-e2e.png)

1. Click **Runs** → **⇄ E2E**.
2. **＋ New scenario** – write a long journey (e.g. "sign up → buy → pay → get email").
3. Tick scenarios and click **▶ Run selected**, or **▶ Run all included**.
4. **⬇ Export all** – download the scenarios as a file.
5. The **Runs** chip below shows past E2E runs and each stage's result.

### 7.5 Sanity (quick check after a new version)

![Sanity](images/09-sanity.png)

Same buttons as E2E, but short. Use it right after developers put a new version online: *"Can everyone still sign in? Does the main thing still work once?"*

### 7.6 Access (who can see what)

![Access](images/10-access.png)

1. Click **Runs** → **🔐 Access**.
2. **＋ New case** – write a rule, e.g. *"A Viewer cannot open the Admin page"*.
3. **▶ Run selected** or **▶ Run all**.

---

## 8. Bugs & Blocked

![Bugs & Blocked](images/11-bugs-blocked.png)

Every case that **failed** (🐞 Bug) or was **blocked** (🟠 Blocked) gets a permanent record here. Nothing is ever forgotten — even after it is fixed.

**What you see:** the case, its type (Bug / Blocked), status (Open / Resolved), module, when it was **first seen** and **last seen**, how many runs it failed, how many times it came back (**Reopened**), and the latest reason.

**Filters at the top:** search box, *Bugs & blocked*, *Open / Resolved*, *All modules*, *Any ticket*, *Checked & not checked*.

**Things you can do on a bug (click its row):**

| Button | What it does |
|---|---|
| **＋ Create in Jira** | Make a Jira ticket from the bug (Jira must be set up in Settings). |
| **Link ticket** | Paste an existing Jira ticket key or link, e.g. `SHOP-42`. **Unlink** removes it. |
| **Open test case** | Jump to the test case. |
| Notes | Write a comment that stays in the history. |

---

## 9. Reports and user stories

### 9.1 QA Updates (quick daily news)

![QA Updates](images/12-qa-updates.png)

1. Click **Reports** → **QA Updates**.
2. The top box is a **traffic light**: 🟢 *Go* or 🔴 *No-go*. It tells you if the program looks ready to release, and why (pass rate, high bugs, acceptance criteria covered, flaky tests, last run).
3. Below, under **QA Updates by user story**:
   - Pick the dates with **From** and **To** (or click **Today**).
   - Tick the stories you want, or click **Select all shown**.
   - Click **Generate update**.
4. Click **Copy** next to a story, or **Copy everything**, and paste it into Teams, Slack or email.

### 9.2 User stories

![User stories](images/13-user-stories.png)

1. Click **Reports** → **📘 User stories**.
2. The table shows each story with how many cases it has, how many passed / failed / blocked, and **AC covered** (how many acceptance criteria have a test case).
3. **＋ New story** – write a story:
   - **Jira ticket** code (e.g. `SHOP-4`), **title**, **status** (Draft / Confirmed / Changed / Dropped)
   - The story text and the **acceptance criteria** (**＋ Add criterion** for each one)
   - Tip: **📋 Paste to fill** – paste the story text and click **Fill the fields**.
   - Click **Save story**.
4. **⟳ Sync sprints** – read the sprints from Jira (needs Jira in Settings).
5. Click a story to open it; **✏️ Edit** or **🗑 Delete**.

> A test case is linked to a story when its **Requirement IDs** field has the story code.

---

## 10. Project: test data and knowledge

### 10.1 Test data (where and who)

![Test data](images/14-test-data.png)

This is **where the robot goes and who it signs in as**. Fill this first in every new project!

1. Click **🗂 Project** → **Test data**.
2. Click **＋ Add**.
3. Pick a kind: 👤 **Accounts**, 🌐 **Environments**, 🔤 **Input formats**, 📦 **Sample values**, 📄 **Other**.
4. Fill in the name and value. Examples:
   - Environments → `App (Dev)` → `https://dev.myapp.com` with the automation variable **BASE_URL**
   - Accounts → `Admin` → username (**TEST_USERNAME**) and password (**TEST_PASSWORD**)
5. Click **Add**.
6. ✏ edits, 🗑 deletes, the copy icon copies a value.

**More than one website?** Some systems have several addresses. The first one uses the names above. The second one uses the same names with `_2` at the end: **BASE_URL_2**, **TEST_USERNAME_2** and **TEST_PASSWORD_2** (the third one uses `_3`, and so on). **🚀 Start testing** adds these for you ([5.2](#52-start-testing-the-easy-way)).

**The website moved to a new address?** Do not use Start testing for that. Click ✏ on the website here and change its value. All its tests then go to the new address.

> 🔒 Passwords are kept only on this computer.

### 10.2 Knowledge (documents for the AI)

![Knowledge](images/15-knowledge.png)

1. Click **🗂 Project** → **📚 Knowledge**.
2. Drag a file onto **Drop files or click to upload** (or click it and choose a file). PDF, Word, Excel, PowerPoint, CSV, text and pictures up to 50 MB.
3. Click a document to preview it, write a short description, **Open ↗**, **⬇ Download** or **🗑 Remove**.

Good things to upload: the approved requirements (BRD), specs, and the Excel/Word templates used by exports. Melon Chat reads them only when you ask (e.g. *"check SHOP-2 against the BRD"*).

---

## 11. Melon Chat (the AI helper)

![Melon Chat](images/16-melon-chat.png)

Melon Chat is like texting a very smart helper who can **read** your project, **explain** things and **do work** (write tests, fix tests, update test cases).

### 11.1 Ask something

1. Click the **🍉 Melon Chat** tab.
2. Click **＋ New chat**.
3. Type in the box at the bottom. Examples:
   - *"Why did the last automation run fail? Explain it simply."*
   - *"Which test cases are Blocked and what would unblock them?"*
   - *"Write test cases for SHOP-3."*
   - *"Write the Playwright test for TC-004."*
4. Press **Enter** to send. (**Shift + Enter** = new line.)
5. Watch the answer appear.

You can also click one of the ready-made questions in the middle.

### 11.2 Approval cards ✋

Before Melon Chat changes a file or runs a command, it may show a card asking for permission:

- **Approve** – yes, this one time.
- **Always allow (this session)** – yes for this chat until it restarts.
- **Reject** – no.

Read the card before you click. If you are not sure, click **Reject** and ask *"what will this do?"*.

### 11.3 The buttons at the top of the chat

| Button | What it does |
|---|---|
| Engine (**Claude** / **Codex**) | Which AI answers. Fixed once the chat has messages. |
| Model (**Default…**) | Which brain size to use. |
| Mode (**Ask before edits…**) | How careful it is: ask before every edit, edit freely, or *Plan* (only think, change nothing). **"Ask before edits" is the safe choice.** |
| **Stop** | Stop the answer. |

### 11.4 The right panel

- **Project knowledge** – the documents from [10.2](#102-knowledge-documents-for-the-ai). **＋** uploads more.
- **Project context** – which folder and branch it works in, and files changed but not saved in git.
- **Jira board** – your Jira tickets (if Jira is set up).

### 11.5 Old chats

The left list keeps every chat. Search with **Search chats…** and click one to continue it.

> 💡 If you see **"Melon Chat service is not running"**, click **Start Melon Chat service**.
> 💡 If the AI hit its usage limit, it waits and continues by itself. You can click **Continue now** or **Do not continue**.

---

## 12. Settings, Trash and Shell

Click the **⚙** at the far right of the tabs.

### 12.1 Settings

![Settings](images/17-settings.png)

Click a section title to open it:

| Section | What you can set |
|---|---|
| **Automation** | **Sign-in retry** (wait and retry cases that failed on login — on by default). **Auto-review** (the AI explains each failure after a run). **Let it fix automation issues** (the AI may repair the test scripts). Time limit, fix attempts, a **scheduled run** (e.g. every weekday at 8:00) and a Teams/Slack message. |
| **Export results** | The **Executed By** name in exported files; whether automation details appear; RTM remarks. Click **Save**. |
| **Backup** | Copy all project data to a folder or Google Drive, now (**Back up now**) or on a schedule. |
| **Jira connection** | Your Jira address, email, API token and board. Press **Test connection** to check it works. |

### 12.2 Trash – getting things back

![Trash](images/18-trash.png)

1. Click **⚙** → **🗑 Trash**.
2. You see every deleted test case and the reason.
3. Click **Restore** to bring one back. 🎉

### 12.3 Shell (for experts)

**⚙** → **>_ Shell** is a real command window on this computer. Only use it if you know commands. If you don't, leave it alone.

---

## 13. AI Integration

![AI Integration](images/20-ai-integration.png)

Click **AI Integration** at the bottom of the left menu. This is shared by **all** projects.

- **Claude Code Setup Manager**
  - **Installation**: is Claude Code installed? (green = yes)
  - **Authentication**: are you logged in? **Switch account**, **Log out**, **Re-check**.
  - **Updates**: **Check for updates**, **Update Claude Code**.
  - **Local service**: is Melon Chat running? (green = yes)
  - **Preferences**: default mode and other choices.
- **Codex Setup Manager** – the same for OpenAI Codex.

You need **at least one** of them logged in to use Melon Chat.

---

## 14. Exporting files

![Export menu](images/05-export-menu.png)

1. Click **⬇ Export results** (top right). A menu appears.
2. Pick what you need:

| Option | What you get |
|---|---|
| **Test Case** | The Excel test case sheet with the latest results. Choose groups (none = all) and a file name. **Previous exports** lets you download older ones again. |
| **Test Scenario** | Scenarios written from the user stories of chosen groups. |
| **RTM** | The traceability matrix (which story has which test cases and results). |
| **Test Report** | The daily test report, with summary, bugs and recommendations filled in. |
| **Test Data** | The test data document, filled from **Project → Test data**. |
| **Defect Tracker** | The Jira bugs per sprint. |

3. Check the preview, then click the download/export button. The file goes to your **Downloads** folder.

> 💡 RTM, Test Report, Test Data and Defect Tracker use templates. Upload your team's template in **Project → Knowledge** first.

---

## 15. If something goes wrong

| What you see | What to do |
|---|---|
| The page does not open at `localhost:3001` | Melon QA is off. Do [section 3](#3-opening-melon-qa) again. |
| "Projects could not be loaded" | The PowerShell window was closed. Start it again. |
| "Melon Chat service is not running" | Click **Start Melon Chat service**. |
| "A run of project X is in progress" | Another project is running. Wait until it finishes. |
| Every test fails at sign in | Check **Project → Test data**: the web address and the test account / password. |
| "Add another website to this project?" | You typed a different website in **🚀 Start testing**. Same system: **Same system, continue**. Different system: **Cancel**, then make a new project ([5.2](#52-start-testing-the-easy-way)). |
| "This project is already being tested" | Click **Continue** to let the AI add the missing test cases, or **Cancel** to change nothing. |
| A case says **Not Automated** | The robot has no script for it yet. Ask Melon Chat: *"Write the Playwright test for TC-005"*. |
| "Jira board not checked" | Set up **⚙ → Settings → Jira connection**. |
| I deleted a test case by mistake | **⚙ → 🗑 Trash → Restore**. |
| Something else | Ask Melon Chat: *"I see this error: … What does it mean?"* or contact the person who installed Melon QA. |

---

## 16. Quick cheat sheet

| I want to… | Click… |
|---|---|
| Start Melon QA | PowerShell → `npm run platform` → open `http://localhost:3001` |
| Make a project | Left menu → **＋ New project** |
| Let the AI test a new website | **🚀 Start testing** (top right) |
| Tell the robot where the app is | **🗂 Project** → **Test data** → **＋ Add** |
| Write a test case | **Test cases** → **＋ New test case** |
| Set a result by hand | Click the case → choose the result → **Save** |
| Run the tests | **▶ Run all automated** (tick **Show browser** to watch) |
| See what broke | **Bugs & Blocked** |
| Send a daily update | **Reports** → **QA Updates** → **Generate update** → **Copy** |
| Download an Excel report | **⬇ Export results** → pick one |
| Ask for help | **🍉 Melon Chat** → **＋ New chat** |
| Get back a deleted case | **⚙** → **🗑 Trash** → **Restore** |

**You did it! 🍉 Happy testing!**
