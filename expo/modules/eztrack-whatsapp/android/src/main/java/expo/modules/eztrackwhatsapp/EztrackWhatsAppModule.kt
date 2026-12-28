package expo.modules.eztrackwhatsapp

import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.pdf.PdfRenderer
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.util.Base64
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.InputStream
import kotlin.math.max
import kotlin.math.roundToInt

class EztrackWhatsAppModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("EztrackWhatsApp")

    AsyncFunction("sendPdf") { contentUri: String, phoneDigits: String?, packageName: String ->
      sendFile(contentUri, "application/pdf", null, phoneDigits, packageName)
    }

    // WhatsApp shows the text as the caption of the image. It ignores the text of a PDF.
    AsyncFunction("sendImage") { contentUri: String, text: String?, phoneDigits: String?, packageName: String ->
      sendFile(contentUri, "image/png", text, phoneDigits, packageName)
    }

    AsyncFunction("pdfToPng") { pdfUri: String, width: Int ->
      renderPdfToPng(pdfUri, width)
    }

    AsyncFunction("resizeSignatureImage") { uriString: String, maxWidth: Int, maxChars: Int ->
      val reactContext = appContext.reactContext ?: throw Exceptions.ReactContextLost()
      resizeImageToDataUrl(reactContext, uriString, maxWidth, maxChars)
    }
  }

  // Start one share intent only. Two fast starts make WhatsApp drop the file.
  private fun sendFile(
    contentUri: String,
    mimeType: String,
    text: String?,
    phoneDigits: String?,
    packageName: String
  ) {
    val reactContext = appContext.reactContext ?: throw Exceptions.ReactContextLost()
    val fileUri = Uri.parse(contentUri)
    val phone = phoneDigits?.trim()?.takeIf { it.isNotEmpty() }
    val intent = Intent(Intent.ACTION_SEND).apply {
      type = mimeType
      setPackage(packageName)
      putExtra(Intent.EXTRA_STREAM, fileUri)
      clipData = ClipData.newRawUri("Invoice", fileUri)
      addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
      if (!text.isNullOrBlank()) putExtra(Intent.EXTRA_TEXT, text)
      // Without a number, WhatsApp shows its contact list.
      if (phone != null) putExtra("jid", "$phone@s.whatsapp.net")
    }
    (appContext.currentActivity ?: reactContext).startActivity(intent)
  }

  // Render all PDF pages, cut the empty white space, and join the pages into one PNG.
  private fun renderPdfToPng(pdfUri: String, width: Int): String {
    val pdfFile = File(Uri.parse(pdfUri).path ?: throw IllegalArgumentException("Invalid PDF path."))
    val pages = mutableListOf<Bitmap>()
    try {
      ParcelFileDescriptor.open(pdfFile, ParcelFileDescriptor.MODE_READ_ONLY).use { fd ->
        PdfRenderer(fd).use { renderer ->
          for (i in 0 until renderer.pageCount) {
            renderer.openPage(i).use { page ->
              val height = (page.height.toDouble() * width / page.width).roundToInt()
              val bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
              bitmap.eraseColor(Color.WHITE)
              page.render(bitmap, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
              val rows = contentRows(bitmap)
              if (rows != null) {
                pages.add(Bitmap.createBitmap(bitmap, 0, rows.first, width, rows.last - rows.first + 1))
              }
              if (pages.lastOrNull() !== bitmap) bitmap.recycle()
            }
          }
        }
      }
      if (pages.isEmpty()) throw IllegalStateException("The PDF is empty.")

      val margin = width / 32
      val joined = Bitmap.createBitmap(
        width,
        pages.sumOf { it.height } + margin * (pages.size + 1),
        Bitmap.Config.ARGB_8888
      )
      joined.eraseColor(Color.WHITE)
      val canvas = Canvas(joined)
      var top = margin
      for (page in pages) {
        canvas.drawBitmap(page, 0f, top.toFloat(), null)
        top += page.height + margin
      }
      val pngFile = File(pdfFile.parentFile, pdfFile.nameWithoutExtension + ".png")
      FileOutputStream(pngFile).use { joined.compress(Bitmap.CompressFormat.PNG, 100, it) }
      joined.recycle()
      return Uri.fromFile(pngFile).toString()
    } finally {
      pages.forEach { if (!it.isRecycled) it.recycle() }
    }
  }

  // First and last row that are not fully white. Null when the page is blank.
  private fun contentRows(bitmap: Bitmap): IntRange? {
    val row = IntArray(bitmap.width)
    fun hasContent(y: Int): Boolean {
      bitmap.getPixels(row, 0, bitmap.width, 0, y, bitmap.width, 1)
      return row.any { it != Color.WHITE }
    }
    val first = (0 until bitmap.height).firstOrNull { hasContent(it) } ?: return null
    val last = (bitmap.height - 1 downTo first).first { hasContent(it) }
    return first..last
  }

  private fun openUriStream(context: Context, uri: Uri): InputStream? {
    if (uri.scheme == "file" && uri.path != null) {
      return FileInputStream(File(uri.path!!))
    }
    return context.contentResolver.openInputStream(uri)
  }

  private fun resizeImageToDataUrl(
    context: Context,
    uriString: String,
    maxWidth: Int,
    maxChars: Int
  ): String {
    val uri = Uri.parse(uriString)
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    // decodeStream returns null here because it reads only the image size.
    val boundsStream = openUriStream(context, uri)
      ?: throw IllegalArgumentException("Cannot open selected image.")
    boundsStream.use { stream -> BitmapFactory.decodeStream(stream, null, bounds) }

    if (bounds.outWidth <= 0 || bounds.outHeight <= 0) {
      throw IllegalArgumentException("Selected file is not a valid image.")
    }

    val safeMaxWidth = max(1, maxWidth)
    var sampleSize = 1
    while (bounds.outWidth / (sampleSize * 2) >= safeMaxWidth) {
      sampleSize *= 2
    }

    val decodeOpts = BitmapFactory.Options().apply { inSampleSize = sampleSize }
    val decoded = openUriStream(context, uri)?.use { stream ->
      BitmapFactory.decodeStream(stream, null, decodeOpts)
    } ?: throw IllegalArgumentException("Cannot decode selected image.")

    var scaled: Bitmap? = null
    var flattened: Bitmap? = null
    try {
      val working = if (decoded.width > safeMaxWidth) {
        val targetHeight = max(1, (decoded.height.toDouble() * safeMaxWidth / decoded.width).roundToInt())
        Bitmap.createScaledBitmap(decoded, safeMaxWidth, targetHeight, true).also {
          scaled = it
        }
      } else {
        decoded
      }

      val isPngSource =
        bounds.outMimeType == "image/png" || uriString.substringBefore('?').lowercase().endsWith(".png")

      if (isPngSource) {
        val pngUrl = encodeBitmap(working, Bitmap.CompressFormat.PNG, 100, "image/png")
        if (pngUrl.length <= maxChars) {
          return pngUrl
        }
      }

      val jpegSource = if (working.hasAlpha()) {
        val opaque = Bitmap.createBitmap(working.width, working.height, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(opaque)
        canvas.drawColor(Color.WHITE)
        canvas.drawBitmap(working, 0f, 0f, null)
        flattened = opaque
        opaque
      } else {
        working
      }

      val qualities = intArrayOf(85, 70, 55, 40)
      var lastJpeg = ""
      for (quality in qualities) {
        lastJpeg = encodeBitmap(jpegSource, Bitmap.CompressFormat.JPEG, quality, "image/jpeg")
        if (lastJpeg.length <= maxChars) {
          return lastJpeg
        }
      }
      return lastJpeg
    } finally {
      if (flattened != null && !flattened!!.isRecycled) {
        flattened!!.recycle()
      }
      if (scaled != null && scaled !== decoded && !scaled!!.isRecycled) {
        scaled!!.recycle()
      }
      if (!decoded.isRecycled) {
        decoded.recycle()
      }
    }
  }

  private fun encodeBitmap(
    bitmap: Bitmap,
    format: Bitmap.CompressFormat,
    quality: Int,
    mimeType: String
  ): String {
    val out = ByteArrayOutputStream()
    bitmap.compress(format, quality, out)
    val b64 = Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP)
    return "data:$mimeType;base64,$b64"
  }
}
