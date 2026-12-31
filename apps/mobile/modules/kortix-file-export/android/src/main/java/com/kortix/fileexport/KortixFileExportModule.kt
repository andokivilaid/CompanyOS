package com.kortix.fileexport

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.graphics.drawable.Icon
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.service.chooser.ChooserAction
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.IOException

/** Saves a picture or a video in the gallery, and hands a file to another app. */
class KortixFileExportModule : Module() {
  private val context: Context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  override fun definition() = ModuleDefinition {
    Name("KortixFileExport")

    // No permission and no prompt from Android 10 on. `false` before it: the
    // caller asks for a folder instead. Rejects a type the gallery does not take.
    AsyncFunction("savePhoto") { uri: String, name: String, mime: String ->
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return@AsyncFunction false
      val video = mime.startsWith("video/")
      val resolver = context.contentResolver
      val values = ContentValues().apply {
        put(MediaStore.MediaColumns.DISPLAY_NAME, name)
        put(MediaStore.MediaColumns.MIME_TYPE, mime)
        put(
          MediaStore.MediaColumns.RELATIVE_PATH,
          "${if (video) Environment.DIRECTORY_MOVIES else Environment.DIRECTORY_PICTURES}/Kortix"
        )
        put(MediaStore.MediaColumns.IS_PENDING, 1)
      }
      val volume = MediaStore.VOLUME_EXTERNAL_PRIMARY
      val target = resolver.insert(
        if (video) MediaStore.Video.Media.getContentUri(volume) else MediaStore.Images.Media.getContentUri(volume),
        values
      ) ?: throw IOException("The gallery did not take the file.")
      try {
        val source = resolver.openInputStream(Uri.parse(uri)) ?: throw IOException("The file is gone.")
        source.use { input ->
          val output = resolver.openOutputStream(target) ?: throw IOException("The gallery did not open the file.")
          output.use { input.copyTo(it) }
        }
        resolver.update(target, ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }, null, null)
      } catch (error: Throwable) {
        resolver.delete(target, null, null)
        throw error
      }
      true
    }

    // The system share sheet. `uri` is a `content://` one other apps may read.
    AsyncFunction("share") { uri: String, name: String, mime: String ->
      val activity = appContext.currentActivity ?: throw Exceptions.MissingActivity()
      val content = Uri.parse(uri)
      val send = Intent(Intent.ACTION_SEND).apply {
        type = mime
        putExtra(Intent.EXTRA_STREAM, content)
        putExtra(Intent.EXTRA_TITLE, name)
        clipData = ClipData.newUri(context.contentResolver, name, content)
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
      }
      val chooser = Intent.createChooser(send, null)
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE && mime.startsWith("image/")) {
        val copy = PendingIntent.getBroadcast(
          context,
          0,
          Intent(context, CopyImageReceiver::class.java).setData(content).putExtra(Intent.EXTRA_TITLE, name),
          PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        chooser.putExtra(
          Intent.EXTRA_CHOOSER_CUSTOM_ACTIONS,
          arrayOf(ChooserAction.Builder(Icon.createWithResource(context, R.drawable.kortix_share_copy), "Copy image", copy).build())
        )
      }
      activity.startActivity(chooser)
    }
  }
}

/** "Copy image" in the share sheet: iOS has its own, Android has none. */
class CopyImageReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    val uri = intent.data ?: return
    val clip = ClipData.newUri(context.contentResolver, intent.getStringExtra(Intent.EXTRA_TITLE), uri)
    context.getSystemService(ClipboardManager::class.java)?.setPrimaryClip(clip)
  }
}
