package com.ridesyncapp

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.provider.OpenableColumns
import android.webkit.MimeTypeMap
import com.facebook.react.bridge.ActivityEventListener
import com.facebook.react.bridge.BaseActivityEventListener
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.WritableNativeArray
import com.facebook.react.bridge.WritableNativeMap
import java.io.File
import java.io.FileOutputStream
import java.util.UUID
import java.util.concurrent.Executors

class AudioPickerModule(private val reactContext: ReactApplicationContext) :
  ReactContextBaseJavaModule(reactContext) {

  private var pendingPromise: Promise? = null
  private val ioExecutor = Executors.newSingleThreadExecutor()

  private val activityListener: ActivityEventListener = object : BaseActivityEventListener() {
    override fun onActivityResult(activity: Activity, requestCode: Int, resultCode: Int, data: Intent?) {
      if (requestCode != PICK_AUDIO_REQUEST) return
      val promise = pendingPromise ?: return
      pendingPromise = null

      if (resultCode != Activity.RESULT_OK || data == null) {
        promise.resolve(WritableNativeArray())
        return
      }

      val uris = mutableListOf<Uri>()
      val clip = data.clipData
      if (clip != null) {
        for (i in 0 until clip.itemCount) {
          clip.getItemAt(i)?.uri?.let { uris.add(it) }
        }
      } else {
        data.data?.let { uris.add(it) }
      }

      if (uris.isEmpty()) {
        promise.resolve(WritableNativeArray())
        return
      }

      ioExecutor.execute {
        try {
          val pickedDir = File(reactContext.cacheDir, "picked_audio").apply { mkdirs() }
          val results = WritableNativeArray()
          val resolver = reactContext.contentResolver

          for (uri in uris) {
            val mimeType = resolver.getType(uri) ?: "audio/mpeg"
            var displayName = "track"
            resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
              if (cursor.moveToFirst()) {
                val idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                if (idx >= 0) {
                  val found = cursor.getString(idx)
                  if (!found.isNullOrBlank()) displayName = found
                }
              }
            }

            val extFromName = displayName.substringAfterLast('.', "").lowercase()
            val extFromMime = MimeTypeMap.getSingleton().getExtensionFromMimeType(mimeType)?.lowercase()
            val ext = when {
              extFromName in ALLOWED_EXTENSIONS -> extFromName
              extFromMime != null && extFromMime in ALLOWED_EXTENSIONS -> extFromMime
              else -> "mp3"
            }

            val safeFileName = if (displayName.contains('.')) displayName else "$displayName.$ext"
            val destFile = File(pickedDir, "${UUID.randomUUID()}.$ext")
            var totalBytes = 0L

            resolver.openInputStream(uri)?.use { input ->
              FileOutputStream(destFile).use { output ->
                val buf = ByteArray(64 * 1024)
                while (true) {
                  val read = input.read(buf)
                  if (read <= 0) break
                  output.write(buf, 0, read)
                  totalBytes += read
                }
              }
            }

            if (totalBytes > 0L && destFile.isFile) {
              val item = WritableNativeMap().apply {
                putString("uri", "file://${destFile.absolutePath}")
                putString("path", destFile.absolutePath)
                putString("name", safeFileName)
                putDouble("size", totalBytes.toDouble())
                putString("mimeType", mimeType)
              }
              results.pushMap(item)
            } else {
              destFile.delete()
            }
          }

          promise.resolve(results)
        } catch (err: Exception) {
          promise.reject("PICKER_READ_ERROR", err.message ?: "Failed to read selected audio files.", err)
        }
      }
    }
  }

  init {
    reactContext.addActivityEventListener(activityListener)
  }

  override fun getName(): String = "RideSyncAudioPicker"

  @ReactMethod
  fun pickAudioFiles(promise: Promise) {
    val activity = reactContext.currentActivity
    if (activity == null) {
      promise.reject("NO_ACTIVITY", "Cannot open file picker while app is in background.")
      return
    }
    if (pendingPromise != null) {
      promise.reject("PICKER_BUSY", "Audio picker is already open.")
      return
    }
    pendingPromise = promise

    try {
      val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
        addCategory(Intent.CATEGORY_OPENABLE)
        type = "audio/*"
        putExtra(
          Intent.EXTRA_MIME_TYPES,
          arrayOf(
            "audio/mpeg",
            "audio/mp4",
            "audio/aac",
            "audio/wav",
            "audio/x-wav",
            "audio/ogg",
            "audio/opus",
            "audio/flac",
          ),
        )
        putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
      }
      activity.startActivityForResult(intent, PICK_AUDIO_REQUEST)
    } catch (err: Exception) {
      pendingPromise = null
      promise.reject("PICKER_LAUNCH_ERROR", err.message ?: "Could not open file picker.", err)
    }
  }

  @ReactMethod
  fun cleanupPickedFiles() {
    ioExecutor.execute {
      File(reactContext.cacheDir, "picked_audio").deleteRecursively()
    }
  }

  companion object {
    private const val PICK_AUDIO_REQUEST = 4812
    private val ALLOWED_EXTENSIONS = setOf("mp3", "m4a", "aac", "wav", "ogg", "opus", "flac")
  }
}
