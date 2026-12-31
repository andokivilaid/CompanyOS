import ExpoModulesCore
import Photos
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
      guard var presenter = self.appContext?.utilities?.currentViewController() else {
        promise.reject("ERR_EXPORT_NO_VIEW", "No view to present the export panel from.")
        return
      }
      while let presented = presenter.presentedViewController, !presented.isBeingDismissed {
        presenter = presented
      }
      guard presenter.presentedViewController == nil, !presenter.isBeingDismissed, !presenter.isBeingPresented else {
        promise.reject("ERR_EXPORT_BUSY", "Another view is currently transitioning.")
        return
      }
      let request = ExportRequest(promise: promise) { [weak self] in self?.pending = nil }
      let panel = UIDocumentPickerViewController(forExporting: [uri], asCopy: true)
      panel.delegate = request
      panel.presentationController?.delegate = request
      self.pending = request
      presenter.present(panel, animated: true)
      // UIKit reports a refused `present` nowhere, and it holds an accepted one
      // back until the panel's process answers: over 2 s on a cold start. So ask
      // late. A false failure deletes the file under a panel that then opens.
      DispatchQueue.main.asyncAfter(deadline: .now() + 15) { [weak panel] in
        if panel?.presentingViewController == nil {
          request.fail("ERR_EXPORT_PRESENT_FAILED", "Could not present the export panel.")
        }
      }
    }.runOnQueue(.main)

    /// Adds a picture or a video to Photos. The first call asks to add only,
    /// never to read. `false` when the person said no: the caller opens the
    /// export panel instead. Rejects a format Photos does not take.
    AsyncFunction("savePhoto") { (uri: URL, name: String, mime: String, promise: Promise) in
      PHPhotoLibrary.requestAuthorization(for: .addOnly) { status in
        guard status == .authorized || status == .limited else { return promise.resolve(false) }
        PHPhotoLibrary.shared().performChanges({
          let options = PHAssetResourceCreationOptions()
          options.originalFilename = name
          PHAssetCreationRequest.forAsset().addResource(with: mime.hasPrefix("video/") ? .video : .photo, fileURL: uri, options: options)
        }) { saved, error in
          if saved { return promise.resolve(true) }
          promise.reject("ERR_PHOTOS_SAVE", error?.localizedDescription ?? "Photos did not take the file.")
        }
      }
    }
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

  func fail(_ code: String, _ message: String) {
    guard let promise else { return }
    self.promise = nil
    onSettle()
    promise.reject(code, message)
  }

  private func settle(_ saved: [String: String]?) {
    guard let promise else { return }
    self.promise = nil
    onSettle()
    promise.resolve(saved)
  }
}
