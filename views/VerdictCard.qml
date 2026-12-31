import QtQuick
import qs.Commons

// What one of the local assistant's checks found, as the check wrote it: the
// verdict in green, amber or red, and its steps folded under it. The model
// explains it below; it can't change what stands here.
Rectangle {
  id: card

  property var island: null
  // { check, line, tone: good | warn | bad, details } (daemon/src/pi/verdict.ts)
  property var verdict: null
  property bool open: false
  readonly property bool foldable: !!verdict && verdict.details !== ""
  readonly property color tone: !verdict ? island.fgDim
    : (verdict.tone === "good" ? island.greenColor : (verdict.tone === "bad" ? island.urgentColor : island.orangeColor))

  height: column.height + island.s(20)
  radius: island.s(14)
  color: Util.alpha(tone, 0.1)
  border.width: 1
  border.color: Util.alpha(tone, 0.3)

  Column {
    id: column
    x: island.s(14)
    y: island.s(10)
    width: parent.width - x * 2
    spacing: island.s(6)

    Item {
      width: parent.width
      height: island.s(16)
      Rectangle {
        id: dot
        anchors.verticalCenter: parent.verticalCenter
        width: island.s(8)
        height: width
        radius: width / 2
        color: card.tone
      }
      Text {
        anchors.left: dot.right
        anchors.leftMargin: island.s(8)
        anchors.right: fold.left
        anchors.rightMargin: island.s(8)
        anchors.verticalCenter: parent.verticalCenter
        text: card.verdict ? card.verdict.check : ""
        textFormat: Text.PlainText
        elide: Text.ElideRight
        font.family: island.fontFamily
        font.pixelSize: island.f(10)
        color: island.fgDim
      }
      Text {
        id: fold
        anchors.right: parent.right
        anchors.verticalCenter: parent.verticalCenter
        visible: card.foldable
        text: card.open ? "Hide steps" : "Show steps"
        textFormat: Text.PlainText
        font.family: island.textFamily
        font.pixelSize: island.f(10)
        color: foldMouse.containsMouse ? island.fg : island.fgDim
      }
    }

    Text {
      objectName: "verdictLine"
      width: parent.width
      text: card.verdict ? card.verdict.line.charAt(0).toUpperCase() + card.verdict.line.slice(1) : ""
      textFormat: Text.PlainText
      wrapMode: Text.Wrap
      font.family: island.textFamily
      font.pixelSize: island.f(14)
      font.weight: Font.DemiBold
      color: card.tone
    }

    Text {
      objectName: "verdictDetails"
      visible: card.open && card.foldable
      width: parent.width
      text: card.verdict ? card.verdict.details : ""
      textFormat: Text.PlainText
      wrapMode: Text.WrapAnywhere
      font.family: island.fontFamily
      font.pixelSize: island.f(11)
      color: island.fg
    }
  }

  MouseArea {
    id: foldMouse
    anchors.fill: parent
    enabled: card.foldable
    hoverEnabled: true
    cursorShape: card.foldable ? Qt.PointingHandCursor : Qt.ArrowCursor
    onClicked: card.open = !card.open
  }
}
