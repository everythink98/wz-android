package expo.modules.image

import com.bumptech.glide.load.engine.cache.DiskCache
import org.junit.Assert.assertEquals
import org.junit.Test

class ImageDiskCacheTest {
  private val mib = 1024L * 1024
  private val standard = DiskCache.Factory.DEFAULT_DISK_CACHE_SIZE.toLong()

  @Test
  fun smallerVolumesKeepGlidesNormalBudget() {
    assertEquals(standard, imageDiskCacheBytes(0))
    assertEquals(standard, imageDiskCacheBytes(2 * 1024 * mib))
  }

  @Test
  fun extraCapacityTracksUsableSpaceUpToHalfAGibibyte() {
    assertEquals(320 * mib, imageDiskCacheBytes(5 * 1024 * mib))
    assertEquals(512 * mib, imageDiskCacheBytes(128 * 1024 * mib))
  }
}
