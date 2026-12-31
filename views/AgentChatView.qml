import QtQuick
import Quickshell
import qs.Commons
import "../IslandModel.js" as Model

// Chat: talk to an agent from the island. Chips on top pick the account (any
// Claude login, API key or local Ollama), the model, and the workspace:
// "Island" (the island's own tools over herdr and your sessions),
// "Secretary" (your secretary repo, with its rules and skills), "Hub"
// (questions for tk-hub) or "Local" (pi, the offline assistant: its own model,
// checks and guard, so no account and no model to pick).
//
// Drop files on the island, or press 󰹑 to capture a screen region, to attach
// them. Tool calls show as badges under the answer; anything that changes
// something asks first on the approval card.
Item {
  id: view

  property var island: null
  readonly property var assistant: island.assistant
  readonly property var chat: assistant.chat
  readonly property var chatAccounts: assistant.accounts.filter(function(a) { return a.kind !== "codex" })
  readonly property var account: {
    var list = chatAccounts
    for (var i = 0; i < list.length; i++) if (list[i].id === chat.profileId) return list[i]
    for (var j = 0; j < list.length; j++) if (list[j].active) return list[j]
    return list.length > 0 ? list[0] : null
  }
  readonly property string model: chat.model || (account ? account.defaultModel : "")
  readonly property bool secretary: chat.workspace === "secretary"
  // Hub mode: questions go to tk-hub (POST /api/ask); "#07", a board or a page jumps there.
  readonly property bool hubMode: chat.workspace === "hub"
  // Local mode: pi over its RPC mode (daemon/src/pi/piBridge.ts).
  readonly property bool localMode: chat.workspace === "local"
  readonly property bool localReady: !!chat.local && chat.local.available
  // The question pi waits for a typed answer to, "" when none.
  readonly property string asking: chat.asking || ""
  // A request of this chat's own, answered here: the island's card stays away while the workspace is open.
  readonly property var approval: {
    var list = assistant.approvals
    for (var i = 0; i < list.length; i++) if (list[i].source === "chat") return list[i]
    return null
  }
  readonly property bool hubReady: !!assistant.hub && assistant.hub.configured
  readonly property var last: chat.messages.length > 0 ? chat.messages[chat.messages.length - 1] : null
  readonly property bool thinking: chat.busy && (!last || last.role === "user" || !last.text)
  // Messages already on screen: the list is rebuilt on every update, and only
  // new ones should rise in.
  property var shownIds: ({})
  readonly property var noMessage: ({ id: "", role: "assistant", text: "", tools: [], attachments: [], verdicts: [], warning: "" })

  function copyText(text) { Quickshell.execDetached(["wl-copy", "--", text]) }
  // Typing while a message holds the focus (text selected in it) goes on in the prompt.
  function typeOn(e) {
    if ((e.modifiers & (Qt.ControlModifier | Qt.AltModifier | Qt.MetaModifier))) { if (!e.matches(StandardKey.Copy) && !e.matches(StandardKey.SelectAll)) chatKey(e); return }
    if (e.text === "" || e.text.charCodeAt(0) < 32) return
    input.forceActiveFocus()
    input.insert(input.cursorPosition, e.text)
    e.accepted = true
  }
  onChatChanged: if (chat.messages.length === 0) shownIds = ({})

  function cycleAccount() {
    var list = chatAccounts
    if (list.length === 0) return
    var i = -1
    for (var k = 0; k < list.length; k++) if (account && list[k].id === account.id) i = k
    var next = list[(i + 1) % list.length]
    // No model: the daemon starts it on the chatModel setting, or the account's default.
    assistant.chatConfigure({ profileId: next.id, model: "" })
  }

  // Island -> Secretary (when there is one) -> Hub (when set up) -> Local (when pi is here) -> Island.
  function cycleWorkspace() {
    var order = ["island"]
    if (assistant.secretary.present || secretary) order.push("secretary")
    if (hubReady || hubMode) order.push("hub")
    if (localReady || localMode) order.push("local")
    if (order.length < 2) return
    var i = order.indexOf(chat.workspace)
    assistant.chatConfigure({ workspace: order[(i + 1) % order.length] })
  }

  // Ctrl+A agent (Island / Secretary), Ctrl+M model, Ctrl+S account, Ctrl+N new chat.
  function chatKey(e) {
    if (!(e.modifiers & Qt.ControlModifier) || (e.modifiers & (Qt.AltModifier | Qt.MetaModifier))) return
    if (e.key === Qt.Key_A) cycleWorkspace()
    else if (e.key === Qt.Key_M) cycleModel()
    else if (e.key === Qt.Key_S) cycleAccount()
    else if (e.key === Qt.Key_N) assistant.chatReset()
    else return
    e.accepted = true
  }

  function cycleModel() {
    if (!account || account.models.length === 0) return
    var i = account.models.indexOf(model)
    assistant.chatConfigure({ model: account.models[(i + 1) % account.models.length] })
  }

  function send() {
    var text = input.text.trim()
    if ((!text && island.chatAttachments.length === 0) || (chat.busy && !asking)) return
    if (asking) {
      if (text) { assistant.chatSend(text, []); input.text = "" }
      return
    }
    if (hubMode) {
      if (!text) return
      var jump = Model.hubJump(text, assistant.agents, assistant.hub.meetings, assistant.hub.url)
      if (jump && island.agents.openHub(jump.url)) {
        assistant.chatNote(text, "Opened " + jump.label + " in the hub.")
      } else {
        assistant.chatSend(text, [])
      }
      input.text = ""
      island.chatAttachments = []
      return
    }
    if (account && !chat.profileId && !localMode) assistant.chatConfigure({ profileId: account.id, model: model })
    assistant.chatSend(text, island.chatAttachments)
    input.text = ""
    island.chatAttachments = []
  }

  // "claude-opus-5-6" → "Opus 5.6"
  function modelLabel(m) {
    var g = /^claude-(opus|sonnet|haiku|fable)-(\d+)(?:-(\d+))?/.exec(m || "")
    if (!g) return m
    return g[1].charAt(0).toUpperCase() + g[1].slice(1) + " " + g[2] + (g[3] && g[3].length < 3 ? "." + g[3] : "")
  }

  // Typing goes straight in whenever the chat is shown: the tab opens, or the island does.
  function focusInput() { Qt.callLater(function() { if (view.visible) input.forceActiveFocus() }) }

  onVisibleChanged: if (visible && island.workspaceTab === "chat") focusInput()

  Connections {
    target: view.island
    function onWorkspaceTabChanged() { if (view.island.workspaceTab === "chat") view.focusInput() }
    function onWorkspaceOpenChanged() { if (view.island.workspaceOpen && view.island.workspaceTab === "chat") view.focusInput() }
    function onViewChanged() { if (view.island.view === "workspace-expanded" && view.island.workspaceTab === "chat") view.focusInput() }
  }

  // ---- left: the avatar, listening or typing
  OmarchyAvatar {
    id: face
    x: island.s(2)
    anchors.bottom: parent.bottom
    anchors.bottomMargin: island.s(2)
    width: island.s(78)
    height: width
    mood: view.chat.busy ? "working" : (view.chat.error ? "approval" : "idle")
    base: island.fg
    ink: island.surface
    accent: island.accentColor
    glow: view.secretary ? island.accentColor : (view.localMode ? "#22d3ee" : "#d97757")
    alert: island.orangeColor
    good: island.greenColor
    lookX: island.lookX
    lookY: island.lookY
    onPoked: input.forceActiveFocus()
  }

  Item {
    id: column
    x: face.width + island.s(16)
    width: parent.width - x
    height: parent.height

    // ---- chips: account · model · workspace, and New
    Row {
      id: header
      spacing: island.s(6)
      height: island.s(26)

      Item {
        visible: !view.localMode
        width: accountChip.implicitWidth
        height: parent.height
        PillButton {
          id: accountChip
          island: view.island
          label: "     " + (view.account ? view.account.label : "No account")
          onClicked: view.cycleAccount()
        }
        Rectangle {
          x: island.s(11)
          anchors.verticalCenter: parent.verticalCenter
          width: island.s(7)
          height: width
          radius: width / 2
          color: view.account && view.account.health === "error" ? island.urgentColor : island.greenColor
        }
      }
      PillButton { island: view.island; label: view.modelLabel(view.model); visible: !!view.model && !view.localMode; onClicked: view.cycleModel() }
      PillButton {
        island: view.island
        label: view.localMode ? "󰌢  Local" : view.hubMode ? "󰖟  Hub" : (view.secretary ? "󰃖  Secretary" : "󰚩  Island")
        visible: view.assistant.secretary.present || view.secretary || view.hubReady || view.hubMode || view.localReady || view.localMode
        selected: view.secretary || view.hubMode || view.localMode
        onClicked: view.cycleWorkspace()
      }
    }

    Text {
      anchors.horizontalCenter: parent.horizontalCenter
      anchors.bottom: inputBar.top
      anchors.bottomMargin: island.s(8)
      visible: view.chat.messages.length === 0 && island.chatAttachments.length === 0
      text: view.localMode ? "Ctrl+A agent  ·  Ctrl+N new  ·  Shift+Enter new line" : "Ctrl+A agent  ·  Ctrl+M model  ·  Ctrl+S account  ·  Ctrl+N new  ·  Shift+Enter new line"
      textFormat: Text.PlainText
      renderType: Text.NativeRendering
      font.family: island.textFamily
      font.pixelSize: island.f(10)
      color: island.fgDim
    }

    PillButton {
      anchors.right: parent.right
      island: view.island
      label: "󰐕  New  (Ctrl+N)"
      visible: view.chat.messages.length > 0
      onClicked: view.assistant.chatReset()
    }

    ListView {
      id: list
      y: header.height + island.s(10)
      width: parent.width
      height: inputBar.y - y - island.s(8) - (requestCard.visible ? requestCard.height + island.s(8) : 0) - (attachRow.visible ? attachRow.height + island.s(6) : 0)
      clip: true
      spacing: island.s(10)
      boundsBehavior: Flickable.StopAtBounds
      // The count, not the array: an answer streaming in then updates its
      // message in place, and a selection or the scroll position survives.
      model: view.chat.messages.length
      // Stays on the newest text until you scroll up to read; scrolling back
      // down to the end, or a new message, picks it up again.
      property bool follow: true
      onMovementStarted: follow = false
      onMovementEnded: follow = contentY + height >= originY + contentHeight - island.s(12)
      onCountChanged: { follow = true; Qt.callLater(function() { list.positionViewAtEnd() }) }
      onContentHeightChanged: if (follow) Qt.callLater(function() { if (list.follow) list.positionViewAtEnd() })
      footer: Item {
        width: list.width
        readonly property bool shown: view.thinking || (view.chat.busy && !!view.chat.status)
        height: shown ? island.s(26) : 0
        // ● ● ● while the answer hasn't started.
        Row {
          visible: parent.shown
          x: island.s(4)
          anchors.verticalCenter: parent.verticalCenter
          spacing: island.s(5)
          Repeater {
            model: 3
            delegate: Rectangle {
              required property int index
              anchors.verticalCenter: parent.verticalCenter
              width: island.s(6)
              height: width
              radius: width / 2
              color: island.fgDim
              SequentialAnimation on opacity {
                running: view.chat.busy
                loops: Animation.Infinite
                PauseAnimation { duration: index * 160 }
                NumberAnimation { to: 1; duration: 260 }
                NumberAnimation { to: 0.25; duration: 260 }
                PauseAnimation { duration: (2 - index) * 160 + 120 }
              }
            }
          }
          // What the local assistant is busy with: "Checking first: net-check".
          Text {
            visible: text !== ""
            leftPadding: island.s(4)
            anchors.verticalCenter: parent.verticalCenter
            text: view.chat.status || ""
            textFormat: Text.PlainText
            font.family: island.textFamily
            font.pixelSize: island.f(11)
            color: island.fgDim
          }
        }
      }

      Text {
        anchors.centerIn: parent
        visible: list.count === 0
        width: parent.width - island.s(40)
        horizontalAlignment: Text.AlignHCenter
        wrapMode: Text.WordWrap
        text: !view.assistant.connected ? "The island daemon isn't running."
          : view.localMode ? "Ask about this laptop: is the network working, why is it slow, which key does… It runs here, offline."
          : view.hubMode ? "Ask the hub: what's blocking pythian, what did the agents finish today… or type #07, a board or a page to jump there"
          : view.secretary ? "Ask your secretary: plan the day, what's booked, draft the hours…"
          : "Ask about your agents: why is one blocked, what did it change, start a task in a new pane…"
        textFormat: Text.PlainText
        font.family: island.textFamily
        font.pixelSize: island.f(12)
        color: island.fgDim
      }

      delegate: Item {
        id: msg
        required property int index
        readonly property var modelData: view.chat.messages[index] || view.noMessage
        readonly property bool mine: modelData.role === "user"
        // What you wrote is one plain piece; an answer is prose and code blocks.
        readonly property var parts: modelData.role === "assistant" ? Model.messageParts(modelData.text)
          : [{ code: false, lang: "", text: modelData.text || "" }]
        width: ListView.view.width
        height: bubble.height
        // Copy the message's text to the clipboard (the Markdown source, not the rendering).
        property bool copied: false
        readonly property bool copyable: !!modelData.text && !(view.chat.busy && index === view.chat.messages.length - 1)
        HoverHandler { id: msgHover }
        Timer { id: copiedReset; interval: 1400; onTriggered: msg.copied = false }

        // New messages rise in.
        opacity: 0
        transform: Translate { id: rise; y: island.s(10) }
        Component.onCompleted: {
          var id = String(modelData.id)
          if (view.shownIds[id]) { opacity = 1; rise.y = 0; return }
          view.shownIds[id] = true
          appear.start()
        }
        ParallelAnimation {
          id: appear
          NumberAnimation { target: msg; property: "opacity"; to: 1; duration: 240; easing.type: Easing.OutCubic }
          NumberAnimation { target: rise; property: "y"; to: 0; duration: 300; easing.type: Easing.OutCubic }
        }

        Rectangle {
          id: bubble
          anchors.right: msg.mine ? parent.right : undefined
          anchors.left: msg.mine ? undefined : parent.left
          width: msg.mine ? Math.min(parent.width * 0.8, body.implicitWidth + island.s(28)) : parent.width
          height: body.height + badges.height + (msg.mine ? island.s(14) : island.s(4))
          radius: msg.mine ? Math.min(height / 2, island.s(16)) : 0
          color: msg.modelData.role === "error" ? Util.alpha(island.urgentColor, 0.16)
            : (msg.mine ? Util.alpha(island.fg, 0.1) : "transparent")

          Column {
            id: body
            x: msg.mine ? island.s(14) : island.s(2)
            y: msg.mine ? island.s(7) : island.s(2)
            width: msg.mine ? bubble.width - island.s(28) : msg.width - island.s(4)
            spacing: island.s(8)

            Text {
              visible: msg.modelData.attachments.length > 0
              text: "📎 " + msg.modelData.attachments.join(", ")
              textFormat: Text.PlainText
              width: Math.min(implicitWidth, msg.width * 0.8 - island.s(28))
              elide: Text.ElideRight
              font.family: island.textFamily
              font.pixelSize: island.f(12)
              color: island.fgDim
            }

            // Local: what the checks found, as they wrote it.
            Repeater {
              model: (msg.modelData.verdicts || []).length
              delegate: VerdictCard {
                required property int index
                island: view.island
                verdict: (msg.modelData.verdicts || [])[index] || null
                width: body.width
              }
            }

            Repeater {
              model: msg.parts.length
              delegate: Item {
                id: part
                required property int index
                readonly property var piece: msg.parts[index] || ({ code: false, lang: "", text: "" })
                readonly property bool code: piece.code
                property bool copied: false
                implicitWidth: partText.implicitWidth
                width: msg.mine ? Math.min(implicitWidth, msg.width * 0.8 - island.s(28)) : body.width
                height: code ? codeBox.height : partText.contentHeight
                visible: piece.text !== "" || code
                Timer { id: partReset; interval: 1400; onTriggered: part.copied = false }

                // A code block: its language and a copy button on top, the code under them.
                Rectangle {
                  id: codeBox
                  visible: part.code
                  width: parent.width
                  height: codeHead.height + partText.contentHeight + island.s(14)
                  radius: island.s(12)
                  color: Util.alpha(island.fg, 0.06)
                  border.width: 1
                  border.color: Util.alpha(island.fg, 0.08)

                  Item {
                    id: codeHead
                    width: parent.width
                    height: island.s(26)
                    Text {
                      x: island.s(12)
                      anchors.verticalCenter: parent.verticalCenter
                      text: part.piece.lang || "code"
                      textFormat: Text.PlainText
                      font.family: island.fontFamily
                      font.pixelSize: island.f(10)
                      color: island.fgDim
                    }
                    Text {
                      id: codeCopy
                      objectName: "codeCopy"
                      anchors.right: parent.right
                      anchors.rightMargin: island.s(12)
                      anchors.verticalCenter: parent.verticalCenter
                      text: part.copied ? "󰄬 Copied" : "󰆏 Copy"
                      textFormat: Text.PlainText
                      font.family: island.fontFamily
                      font.pixelSize: island.f(10)
                      color: part.copied ? island.greenColor : (codeMouse.containsMouse ? island.fg : island.fgDim)
                      MouseArea {
                        id: codeMouse
                        anchors.fill: parent
                        anchors.margins: -island.s(6)
                        hoverEnabled: true
                        cursorShape: Qt.PointingHandCursor
                        onClicked: { view.copyText(part.piece.text); part.copied = true; partReset.restart() }
                      }
                    }
                  }
                }

                // Read-only, so it can be selected with the mouse and copied with Ctrl+C.
                TextEdit {
                  id: partText
                  objectName: "partText"
                  x: part.code ? island.s(12) : 0
                  y: part.code ? codeHead.height : 0
                  width: part.width - x * 2
                  readOnly: true
                  selectByMouse: true
                  textFormat: msg.mine || part.code || msg.modelData.role === "error" ? TextEdit.PlainText : TextEdit.MarkdownText
                  text: part.piece.text
                  wrapMode: part.code ? TextEdit.WrapAnywhere : TextEdit.Wrap
                  font.family: part.code ? island.fontFamily : island.textFamily
                  font.pixelSize: island.f(part.code ? 13 : 14)
                  font.weight: msg.mine ? Font.Medium : Font.Normal
                  color: island.fg
                  selectionColor: Util.alpha(island.accentColor, 0.4)
                  selectedTextColor: island.fg
                  onActiveFocusChanged: if (!activeFocus) deselect()
                  onLinkActivated: function(link) { island.openLink(link) }
                  Keys.onEscapePressed: island.collapse()
                  Keys.onPressed: function(e) { view.typeOn(e) }
                  HoverHandler { cursorShape: partText.hoveredLink ? Qt.PointingHandCursor : Qt.IBeamCursor }
                }
              }
            }

            // Local: the harness still finds the answer wrong after sending it back.
            Rectangle {
              objectName: "warning"
              visible: !!msg.modelData.warning
              width: body.width
              height: warnText.implicitHeight + island.s(16)
              radius: island.s(12)
              color: Util.alpha(island.orangeColor, 0.14)
              Text {
                id: warnText
                x: island.s(12)
                y: island.s(8)
                width: parent.width - x * 2
                text: "󰀦  " + (msg.modelData.warning || "")
                textFormat: Text.PlainText
                wrapMode: Text.Wrap
                font.family: island.textFamily
                font.pixelSize: island.f(12)
                color: island.orangeColor
              }
            }
          }

          Rectangle {
            id: copyButton
            visible: msg.copyable && (msgHover.hovered || msg.copied)
            z: 2
            anchors.right: parent.right
            anchors.rightMargin: island.s(msg.mine ? 4 : 2)
            anchors.top: parent.top
            anchors.topMargin: island.s(msg.mine ? 3 : 0)
            width: island.s(24)
            height: width
            radius: width / 2
            color: Util.alpha(island.surface, 0.9)
            border.width: 1
            border.color: Util.alpha(island.fg, 0.12)

            Text {
              anchors.centerIn: parent
              text: msg.copied ? "󰄬" : "󰆏"
              textFormat: Text.PlainText
              renderType: Text.NativeRendering
              font.family: island.fontFamily
              font.pixelSize: island.f(12)
              color: msg.copied ? island.greenColor : island.fg
            }

            MouseArea {
              anchors.fill: parent
              hoverEnabled: true
              cursorShape: Qt.PointingHandCursor
              onClicked: {
                view.copyText(msg.modelData.text)
                msg.copied = true
                copiedReset.restart()
              }
            }
          }

          Flow {
            id: badges
            x: body.x
            y: body.y + body.height + (msg.modelData.tools.length ? island.s(6) : 0)
            width: bubble.width - island.s(8)
            spacing: island.s(5)
            height: msg.modelData.tools.length ? implicitHeight + island.s(2) : 0

            Repeater {
              model: msg.modelData.tools
              delegate: Rectangle {
                required property var modelData
                readonly property color tone: modelData.status === "done" ? island.greenColor
                  : (modelData.status === "running" ? island.accentColor : island.urgentColor)
                width: badgeText.width + island.s(14)
                height: island.s(20)
                radius: height / 2
                color: Util.alpha(tone, 0.14)

                Text {
                  id: badgeText
                  anchors.centerIn: parent
                  text: (parent.modelData.status === "running" ? "󰑮 " : parent.modelData.status === "done" ? "󰄬 " : "󰅖 ")
                    + parent.modelData.name + (parent.modelData.summary ? " · " + parent.modelData.summary : "")
                  textFormat: Text.PlainText
                  renderType: Text.NativeRendering
                  elide: Text.ElideRight
                  width: Math.min(implicitWidth, island.s(300))
                  font.family: island.fontFamily
                  font.pixelSize: island.f(10)
                  color: parent.tone
                }
              }
            }
          }
        }
      }
    }

    ApprovalCard {
      id: requestCard
      visible: !!view.approval
      anchors.left: parent.left
      anchors.right: parent.right
      anchors.bottom: attachRow.visible ? attachRow.top : inputBar.top
      anchors.bottomMargin: island.s(6)
      height: visible ? (view.approval.questions.length || view.approval.reason ? Model.approvalSize(view.approval).h - island.s(10) : island.s(118)) : 0
      island: view.island
      approval: view.approval
      compact: true
    }

    Row {
      id: attachRow
      visible: island.chatAttachments.length > 0
      anchors.bottom: inputBar.top
      anchors.bottomMargin: island.s(6)
      spacing: island.s(5)
      height: island.s(22)

      Repeater {
        model: island.chatAttachments
        delegate: Rectangle {
          required property var modelData
          required property int index
          width: chip.implicitWidth + island.s(16)
          height: island.s(22)
          radius: height / 2
          color: Util.alpha(island.accentColor, 0.16)
          Text {
            id: chip
            anchors.centerIn: parent
            text: "📎 " + String(parent.modelData).split("/").pop() + "  ×"
            textFormat: Text.PlainText
            font.family: island.textFamily
            font.pixelSize: island.f(10)
            color: island.fg
          }
          MouseArea {
            anchors.fill: parent
            cursorShape: Qt.PointingHandCursor
            onClicked: { var l = island.chatAttachments.slice(); l.splice(parent.index, 1); island.chatAttachments = l }
          }
        }
      }
    }

    // ---- the prompt
    Rectangle {
      id: inputBar
      anchors.left: parent.left
      anchors.right: parent.right
      anchors.bottom: parent.bottom
      // One line to start with; grows with what is typed, up to eight, then scrolls.
      height: Math.max(island.s(42), Math.min(input.contentHeight, inputLine.height * 8) + island.s(20))
      radius: island.s(21)
      color: Util.alpha(island.fg, input.activeFocus ? 0.1 : 0.07)
      border.width: 1
      border.color: Util.alpha(input.activeFocus ? island.accentColor : island.fg, input.activeFocus ? 0.45 : 0.06)
      Behavior on color { ColorAnimation { duration: 180 } }
      Behavior on border.color { ColorAnimation { duration: 180 } }

      IconButton {
        id: captureButton
        anchors.left: parent.left
        anchors.leftMargin: island.s(6)
        anchors.bottom: parent.bottom
        anchors.bottomMargin: (island.s(42) - height) / 2
        glyph: "󰹑"
        glyphSize: island.f(14)
        color: island.fgDim
        fontFamily: island.fontFamily
        onClicked: island.captureRegion()
      }

      TextMetrics {
        id: inputMetrics
        font: input.font
        text: "X"
      }
      Item { id: inputLine; height: inputMetrics.height }

      Flickable {
        id: inputFlick
        anchors.left: captureButton.right
        anchors.leftMargin: island.s(4)
        anchors.right: sendButton.left
        anchors.rightMargin: island.s(8)
        anchors.verticalCenter: parent.verticalCenter
        height: Math.min(input.contentHeight, inputLine.height * 8)
        contentWidth: width
        contentHeight: input.contentHeight
        boundsBehavior: Flickable.StopAtBounds
        clip: true

        TextEdit {
          id: input
          width: inputFlick.width
          wrapMode: TextEdit.Wrap
          textFormat: TextEdit.PlainText
          selectByMouse: true
          font.family: island.textFamily
          font.pixelSize: island.f(14)
          color: island.fg
          selectionColor: Util.alpha(island.accentColor, 0.4)
          enabled: view.assistant.connected
          focus: true
          // Keep the cursor's line in sight once the text scrolls.
          onCursorRectangleChanged: {
            var c = cursorRectangle
            if (c.y < inputFlick.contentY) inputFlick.contentY = c.y
            else if (c.y + c.height > inputFlick.contentY + inputFlick.height) inputFlick.contentY = c.y + c.height - inputFlick.height
          }
          Keys.onEscapePressed: island.collapse()
          // Enter sends, Shift+Enter starts a new line.
          Keys.onPressed: function(e) {
            if ((e.key === Qt.Key_Return || e.key === Qt.Key_Enter) && !(e.modifiers & Qt.ShiftModifier)) {
              e.accepted = true
              view.send()
              return
            }
            view.chatKey(e)
          }

          Text {
            anchors.fill: parent
            verticalAlignment: Text.AlignVCenter
            visible: !input.text
            text: view.asking ? view.asking : view.chat.messages.length > 0 ? "Continue…" : (view.localMode ? "Ask your laptop…" : view.hubMode ? "Ask the hub, or #07…" : (view.secretary ? "Ask your secretary…" : "Ask the island…"))
            textFormat: Text.PlainText
            font: input.font
            color: Util.alpha(island.fg, 0.38)
          }
        }
      }

      // White disc with an arrow; a square to stop while it answers.
      Rectangle {
        id: sendButton
        anchors.right: parent.right
        anchors.rightMargin: island.s(6)
        anchors.bottom: parent.bottom
        anchors.bottomMargin: island.s(6)
        width: island.s(30)
        height: width
        radius: width / 2
        // Busy, but waiting for what you type: sends once there is something to send.
        readonly property bool stops: view.chat.busy && !(view.asking && input.text.trim() !== "")
        readonly property bool ready: view.chat.busy || input.text.trim() !== "" || island.chatAttachments.length > 0
        color: stops ? island.urgentColor : island.fg
        opacity: ready ? 1 : 0.35
        scale: sendMouse.pressed ? 0.88 : 1
        Behavior on opacity { NumberAnimation { duration: 160 } }
        Behavior on scale { NumberAnimation { duration: 120; easing.type: Easing.OutCubic } }
        Behavior on color { ColorAnimation { duration: 180 } }

        Text {
          anchors.centerIn: parent
          text: sendButton.stops ? "󰓛" : "󰁝"
          textFormat: Text.PlainText
          renderType: Text.NativeRendering
          font.family: island.fontFamily
          font.pixelSize: island.f(15)
          color: island.surface
        }
        MouseArea {
          id: sendMouse
          anchors.fill: parent
          cursorShape: Qt.PointingHandCursor
          onClicked: sendButton.stops ? view.assistant.chatStop() : view.send()
        }
      }
    }
  }

  // Typing goes straight in when the tab opens.
  Component.onCompleted: input.forceActiveFocus()
}
