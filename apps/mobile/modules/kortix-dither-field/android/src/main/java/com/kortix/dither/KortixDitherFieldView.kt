package com.kortix.dither

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Paint
import android.os.Handler
import android.os.HandlerThread
import android.os.SystemClock
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.views.ExpoView
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.roundToInt
import kotlin.math.sin
import kotlin.math.sqrt

/**
 * The web sign-in page's dither band: flowing noise in light bands, cut into
 * dots by an 8x8 Bayer threshold, fading out from the top edge.
 *
 * One bitmap pixel is one 2dp cell, so a frame is about 30,000 cells. A
 * background thread computes it 15 times a second while the view is on screen;
 * the main thread only draws the bitmap.
 */
class KortixDitherFieldView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  @Volatile var ink = 0
  @Volatile var bandDp = 150f
  @Volatile var still = false

  // A whole number of pixels per cell, or the dots come out uneven.
  private val cell = max(1, (2 * resources.displayMetrics.density).roundToInt())
  private val paint = Paint().apply { isFilterBitmap = false }

  private var thread: HandlerThread? = null
  @Volatile private var worker: Handler? = null
  private var bitmap: Bitmap? = null
  private var shown = false

  init {
    setWillNotDraw(false)
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    restart()
  }

  override fun onDetachedFromWindow() {
    super.onDetachedFromWindow()
    stop()
  }

  override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
    super.onSizeChanged(w, h, oldw, oldh)
    restart()
  }

  override fun onVisibilityAggregated(isVisible: Boolean) {
    super.onVisibilityAggregated(isVisible)
    shown = isVisible
    restart()
  }

  /** Main thread. Starts the frames over for the current props, size and visibility. */
  fun restart() {
    stop()
    if (!isAttachedToWindow || !shown || width == 0 || height == 0) return
    val frame = Frame((width + cell - 1) / cell, (height + cell - 1) / cell)
    val started = HandlerThread("KortixDither", android.os.Process.THREAD_PRIORITY_BACKGROUND).apply { start() }
    val handler = Handler(started.looper)
    thread = started
    worker = handler
    handler.post(object : Runnable {
      override fun run() {
        val begin = SystemClock.uptimeMillis()
        // The clock runs across restarts, so a stop shows the frame it stopped on.
        frame.compute((begin % CLOCK_WRAP_MS) / 1000f)
        val next = Bitmap.createBitmap(frame.pixels, frame.cols, frame.rows, Bitmap.Config.ARGB_8888)
        post {
          if (worker === handler) {
            bitmap = next
            invalidate()
          }
        }
        if (!still && worker === handler) handler.postAtTime(this, begin + FRAME_MS)
      }
    })
  }

  private fun stop() {
    worker?.removeCallbacksAndMessages(null)
    worker = null
    thread?.quitSafely()
    thread = null
  }

  override fun onDraw(canvas: Canvas) {
    super.onDraw(canvas)
    val image = bitmap ?: return
    canvas.save()
    canvas.scale(cell.toFloat(), cell.toFloat())
    canvas.drawBitmap(image, 0f, 0f, paint)
    canvas.restore()
  }

  private inner class Frame(val cols: Int, val rows: Int) {
    val pixels = IntArray(cols * rows)
    private val flowCols = (cols + 1) / 2
    private val flows = FloatArray(flowCols * ((rows + 1) / 2))

    /** How much of the field each cell shows: the band under the top edge over an ellipse from its centre. */
    private val mask = FloatArray(cols * rows).also { mask ->
      val cellDp = cell / resources.displayMetrics.density
      for (y in 0 until rows) {
        val down = y * cellDp
        val band = (1 - down / bandDp).coerceIn(0f, 1f)
        for (x in 0 until cols) {
          val across = (x + 0.5f) / cols * 2 - 1
          val reach = down / (bandDp * 2)
          val ellipse = (1 - sqrt(across * across + reach * reach)).coerceIn(0f, 1f)
          mask[y * cols + x] = band + ellipse * (1 - band)
        }
      }
    }

    fun compute(time: Float) {
      val rgb = ink and 0xFFFFFF
      val alpha = 255 * INK_ALPHA
      val t = time * 0.06f
      // The flow is smooth over several cells: one sample serves a 2x2 block.
      for (y in 0 until rows step 2) {
        val sy = (rows - 1 - y).toFloat() / rows * 2.4f
        for (x in 0 until cols step 2) {
          if (mask[y * cols + x] < 0.01f) continue
          val sx = x.toFloat() / rows * 1.6f + t
          flows[(y shr 1) * flowCols + (x shr 1)] = fbm(sx + fbm(sx * 1.5f + t, sy * 1.5f + t), sy)
        }
      }
      for (y in 0 until rows) {
        // Measured from the bottom, as in the web shader: light falls from the top.
        val up = (rows - 1 - y).toFloat() / rows
        val light = 0.35f + 0.65f * up
        for (x in 0 until cols) {
          val at = y * cols + x
          val coverage = mask[at]
          val threshold = BAYER[(y and 7) * 8 + (x and 7)]
          // The bands and the flow only darken, so a cell out of reach needs no noise.
          if (coverage < 0.02f || threshold >= light) {
            pixels[at] = 0
            continue
          }
          val flow = flows[(y shr 1) * flowCols + (x shr 1)]
          val bands = 0.5f + 0.5f * sin(up * 18 + flow * 8)
          val level = light * (0.35f + 0.65f * bands) * (0.6f + 0.4f * flow)
          pixels[at] = if (threshold <= level) ((alpha * coverage).toInt() shl 24) or rgb else 0
        }
      }
    }
  }

  private companion object {
    const val FRAME_MS = 66L
    const val CLOCK_WRAP_MS = 3_600_000L
    const val INK_ALPHA = 0.55f

    /** The 8x8 ordered threshold, 0 to 1, a touch above zero so black stays black. */
    val BAYER = FloatArray(64) { i ->
      var x = i % 8
      var y = i / 8
      var value = 0
      repeat(3) {
        value = value * 4 + ((x xor y) and 1) * 2 + (y and 1)
        x = x shr 1
        y = y shr 1
      }
      value / 64f + 0.02f
    }

    /** Random heights on a repeating 256x256 grid; a lookup is far cheaper than a hash per corner. */
    val LATTICE = FloatArray(65536).also { grid ->
      val random = java.util.Random(7)
      for (i in grid.indices) grid[i] = random.nextFloat()
    }

    fun noise(x: Float, y: Float): Float {
      val fx = floor(x)
      val fy = floor(y)
      val ix = fx.toInt() and 255
      val iy = (fy.toInt() and 255) shl 8
      val ix1 = (ix + 1) and 255
      val iy1 = (iy + 256) and 0xFF00
      val dx = x - fx
      val dy = y - fy
      val u = dx * dx * (3 - 2 * dx)
      val v = dy * dy * (3 - 2 * dy)
      val top = LATTICE[iy or ix] + (LATTICE[iy or ix1] - LATTICE[iy or ix]) * u
      val bottom = LATTICE[iy1 or ix] + (LATTICE[iy1 or ix1] - LATTICE[iy1 or ix]) * u
      return top + (bottom - top) * v
    }

    fun fbm(startX: Float, startY: Float): Float {
      var x = startX
      var y = startY
      var value = 0f
      var weight = 0.5f
      repeat(4) {
        value += weight * noise(x, y)
        x = x * 2.03f + 4.1f
        y = y * 2.03f + 1.7f
        weight *= 0.5f
      }
      return value
    }
  }
}
