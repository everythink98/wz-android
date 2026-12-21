package expo.modules.image

import com.bumptech.glide.GeneratedAppGlideModuleImpl
import com.bumptech.glide.Glide
import com.bumptech.glide.Registry
import com.bumptech.glide.load.Options
import com.bumptech.glide.load.ResourceDecoder
import com.bumptech.glide.load.data.InputStreamRewinder
import com.bumptech.glide.load.engine.bitmap_recycle.LruArrayPool
import com.bumptech.glide.load.resource.bitmap.DefaultImageHeaderParser
import com.bumptech.glide.load.resource.gif.GifDrawable
import com.bumptech.glide.provider.ResourceDecoderRegistry
import com.github.penfeizhou.animation.decode.FrameSeqDecoder
import com.github.penfeizhou.animation.glide.AnimationDecoderOption
import java.io.File
import java.io.InputStream
import java.nio.ByteBuffer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33], manifest = Config.NONE, shadows = [AnimationProbeTest.AvifShadow::class])
class AnimationProbeTest {
  // Keep Glide's generated module order, including GIF priority and any duplicate probes.
  private val probes = ResourceDecoderRegistry()

  @Before
  fun registerDecoders() {
    val registry = object : Registry() {
      override fun <D, R> prepend(data: Class<D>, resource: Class<R>, decoder: ResourceDecoder<D, R>): Registry {
        probes.prepend("animations", decoder, data, resource)
        return super.prepend(data, resource, decoder)
      }
    }
    registry.register(DefaultImageHeaderParser())
    val context = RuntimeEnvironment.getApplication()
    GeneratedAppGlideModuleImpl(context).registerComponents(context, Glide.get(context), registry)
    AvifShadow.inputBytes = 0
  }

  private fun <T : Any> match(type: Class<T>, source: T, options: Options = Options()): Class<*>? =
    probes.getResourceClasses(type, Any::class.java).firstOrNull { resource ->
      probes.getDecoders(type, resource).any { it.handles(source, options) }
    }

  @Test
  fun cachedPhotosCanStartDecodingFromAStreamWithTheBufferAvailableAsFallback() {
    val context = RuntimeEnvironment.getApplication()
    val file = File(context.cacheDir, "cached-photo")
    val paths = Glide.get(context).registry.getModelLoaders(file)
      .mapNotNull { it.buildLoadData(file, 975, 1463, Options())?.fetcher?.dataClass }
    assertEquals(InputStream::class.java, paths.first())
    assertEquals(1, paths.count { it == InputStream::class.java })
    assertEquals(1, paths.count { it == ByteBuffer::class.java })
  }

  @Test
  fun largePhotosReachTheBitmapDecoderIntact() {
    // All larger than Glide's 5 MiB rewind window. Only the identifying headers matter here.
    val photo = ByteArray(6 * 1024 * 1024)
    fun checkPhoto(header: String) {
      val bytes = hex(header)
      photo.fill(0)
      bytes.copyInto(photo)
      val buffer = ByteBuffer.allocateDirect(photo.size).put(photo).apply { flip() }.asReadOnlyBuffer()
      assertNull(match(ByteBuffer::class.java, buffer))
      assertEquals(0, buffer.position())
      val input = InputStreamRewinder(photo.inputStream(), LruArrayPool())
      try {
        assertNull(match(InputStream::class.java, input.rewindAndGet()))
        val restored = input.rewindAndGet()
        for (byte in bytes) assertEquals(byte.toInt() and 255, restored.read())
      } finally {
        input.cleanup()
      }
      assertEquals(0, AvifShadow.inputBytes)
    }
    checkPhoto("ff d8 ff e0 00 10 4a 46 49 46 00")
    checkPhoto("52 49 46 46 f8 ff 5f 00 57 45 42 50 56 50 38 58 0a 00 00 00 10 00 00 00 00 00 00 00 00 00")
    checkPhoto(
      "89 50 4e 47 0d 0a 1a 0a 00 00 00 0d 49 48 44 52 00 00 00 01 00 00 00 01 08 06 00 00 00 1f 15 c4 89 " +
        "00 5f ff c0 49 44 41 54"
    )
  }

  @Test
  fun animationHeadersKeepTheirDecodersAndRequestOptions() {
    fun checkHeader(bytes: ByteArray, expected: Class<*>?, options: Options = Options()) {
      assertEquals(expected, match(ByteBuffer::class.java, ByteBuffer.wrap(bytes), options))
      assertEquals(expected, match(InputStream::class.java, bytes.inputStream(), options))
    }
    val webp = "RIFF".toByteArray() + hex("16 00 00 00") + "WEBPVP8X".toByteArray() +
      hex("0a 00 00 00 02 00 00 00 00 00 00 00 00 00")
    val png = hex(
      "89 50 4e 47 0d 0a 1a 0a 00 00 00 0d 49 48 44 52 00 00 00 01 00 00 00 01 08 06 00 00 00 1f 15 c4 89"
    )
    val control = hex("00 00 00 08") + "acTL".toByteArray() +
      hex("00 00 00 02 00 00 00 00 f3 8d 93 70")
    val avif = hex("00 00 00 18") + "ftypavis".toByteArray() + ByteArray(4) + "avifmif1".toByteArray()
    checkHeader("GIF89a".toByteArray(), GifDrawable::class.java)
    checkHeader(webp, FrameSeqDecoder::class.java)
    checkHeader(png + control, FrameSeqDecoder::class.java)
    // Ancillary chunks, even unusually large ones, must not turn an APNG into a static image.
    val metadata = hex("00 02 00 00") + "tEXt".toByteArray() + ByteArray(128 * 1024 + 4)
    checkHeader(png + metadata + control, FrameSeqDecoder::class.java)
    checkHeader(png + hex("00 00 00"), null)
    checkHeader(avif, FrameSeqDecoder::class.java)
    checkHeader(avif, null, Options().set(AnimationDecoderOption.DISABLE_ANIMATION_AVIF_DECODER, true))
    checkHeader(hex("ff 00 d8 00 00 00 00 00"), null)
  }

  private fun hex(bytes: String) = bytes.split(' ').map { it.toInt(16).toByte() }.toByteArray()

  // Only replace the native libavif boundary. All four animation probes run their real code.
  @Implements(className = "org.aomedia.avif.android.AvifDecoder", isInAndroidSdk = false)
  class AvifShadow {
    companion object {
      var inputBytes = 0

      @JvmStatic @Implementation fun __staticInitializer__() = Unit

      @JvmStatic @Implementation fun isAvifImage(buffer: ByteBuffer): Boolean {
        inputBytes += buffer.remaining()
        return buffer.remaining() >= 12 && buffer.getInt(4) == 0x66747970 && buffer.getInt(8) == 0x61766973
      }
    }
  }
}
