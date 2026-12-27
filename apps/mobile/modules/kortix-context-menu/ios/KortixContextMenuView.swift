import ExpoModulesCore
import UIKit

/// A plain container for React Native children with the system context menu
/// (`UIContextMenuInteraction`). React Native lays the children out as usual;
/// a long press lifts this view as the preview, blurs the rest, and opens a
/// `UIMenu` (Liquid Glass on iOS 26). An action can be red (`destructive`),
/// dimmed (`disabled`) or checked, and `section` groups the actions into
/// inline menus with a divider between them.
final class KortixContextMenuView: ExpoView, UIContextMenuInteractionDelegate {
  let onPressAction = EventDispatcher()

  var menuTitle = ""
  var actions: [ContextMenuAction] = []
  var previewCornerRadius: CGFloat = 0

  private var interaction: UIContextMenuInteraction?

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    setEnabled(true)
  }

  func setEnabled(_ enabled: Bool) {
    if enabled, interaction == nil {
      let added = UIContextMenuInteraction(delegate: self)
      addInteraction(added)
      interaction = added
    } else if !enabled, let current = interaction {
      removeInteraction(current)
      interaction = nil
    }
  }

  func contextMenuInteraction(
    _ interaction: UIContextMenuInteraction,
    configurationForMenuAtLocation location: CGPoint
  ) -> UIContextMenuConfiguration? {
    guard !actions.isEmpty else { return nil }
    return UIContextMenuConfiguration(identifier: nil, previewProvider: nil) { [weak self] _ in
      guard let self else { return nil }
      return UIMenu(title: self.menuTitle, children: self.menuChildren())
    }
  }

  /// One run of actions per `section`, in order. A single run is the menu's
  /// own children; several become inline menus, which UIKit separates with
  /// a divider (Delete alone at the bottom).
  private func menuChildren() -> [UIMenuElement] {
    var groups: [[UIAction]] = []
    var lastSection: Int?
    for action in actions {
      let item = makeAction(action)
      if lastSection == action.section, !groups.isEmpty {
        groups[groups.count - 1].append(item)
      } else {
        groups.append([item])
      }
      lastSection = action.section
    }
    if groups.count <= 1 { return groups.first ?? [] }
    return groups.map { UIMenu(title: "", options: .displayInline, children: $0) }
  }

  private func makeAction(_ action: ContextMenuAction) -> UIAction {
    var attributes: UIMenuElement.Attributes = []
    if action.destructive { attributes.insert(.destructive) }
    if action.disabled { attributes.insert(.disabled) }
    let id = action.id
    let item = UIAction(
      title: action.title,
      image: action.systemImage.flatMap { UIImage(systemName: $0) },
      attributes: attributes,
      state: action.checked ? .on : .off
    ) { [weak self] _ in
      self?.onPressAction(["id": id])
    }
    // iOS 15+; the pod's floor is 16.4.
    if let subtitle = action.subtitle, !subtitle.isEmpty {
      item.subtitle = subtitle
    }
    return item
  }

  // The lifted preview is this view, clipped to the content's corners
  // (`previewCornerRadius`: a message bubble, a session row).
  func contextMenuInteraction(
    _ interaction: UIContextMenuInteraction,
    configuration: UIContextMenuConfiguration,
    highlightPreviewForItemWithIdentifier identifier: NSCopying
  ) -> UITargetedPreview? {
    targetedPreview()
  }

  func contextMenuInteraction(
    _ interaction: UIContextMenuInteraction,
    configuration: UIContextMenuConfiguration,
    dismissalPreviewForItemWithIdentifier identifier: NSCopying
  ) -> UITargetedPreview? {
    targetedPreview()
  }

  private func targetedPreview() -> UITargetedPreview? {
    guard window != nil else { return nil }
    let parameters = UIPreviewParameters()
    parameters.backgroundColor = .clear
    parameters.visiblePath = UIBezierPath(roundedRect: bounds, cornerRadius: previewCornerRadius)
    return UITargetedPreview(view: self, parameters: parameters)
  }
}
