import ExpoModulesCore
import UIKit

/// Download on iOS: the system export panel
/// (`UIDocumentPickerViewController(forExporting:asCopy:)`). The person picks a
/// folder in Files and the system saves a copy of the file there under its own
/// name, renaming it when the name is taken. Never the folder picker
/// (`forOpeningContentTypes: [.folder]`): its only action reads Open.
public final class KortixFileExportModule: Module {
  private var pending: ExportRequest?

  public func definition() -> ModuleDefinition {
    Name("KortixFileExport")

    /// Resolves `{ name, folder }` of the saved copy, or `null` on cancel.
    AsyncFunction("exportFile") { (uri: URL, promise: Promise) in
      guard self.pending == nil else {
        promise.reject("ERR_EXPORT_IN_PROGRESS", "An export is already open.")
        return
      }
      guard let presenter = self.appContext?.utilities?.currentViewController() else {
        promise.reject("ERR_EXPORT_NO_VIEW", "No view to present the export panel from.")
        return
      }
      let request = ExportRequest(promise: promise) { [weak self] in self?.pending = nil }
      let panel = UIDocumentPickerViewController(forExporting: [uri], asCopy: true)
      panel.delegate = request
      panel.presentationController?.delegate = request
      self.pending = request
      presenter.present(panel, animated: true)
    }.runOnQueue(.main)
  }
}

/// One open export panel: settles its promise once, on save, cancel or a swipe down.
private final class ExportRequest: NSObject, UIDocumentPickerDelegate, UIAdaptivePresentationControllerDelegate {
  private var promise: Promise?
  private let onSettle: () -> Void

  init(promise: Promise, onSettle: @escaping () -> Void) {
    self.promise = promise
    self.onSettle = onSettle
  }

  /// In export mode `urls` are the saved copies.
  func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
    guard let saved = urls.first else { return settle(nil) }
    settle(["name": saved.lastPathComponent, "folder": saved.deletingLastPathComponent().lastPathComponent])
  }

  func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
    settle(nil)
  }

  func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
    settle(nil)
  }

  private func settle(_ saved: [String: String]?) {
    guard let promise else { return }
    self.promise = nil
    onSettle()
    promise.resolve(saved)
  }
}
