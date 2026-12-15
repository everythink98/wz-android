package com.wz.reader

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import java.io.File
import java.io.IOException
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit

private val imageTaskProcessStartedAt = System.currentTimeMillis()
private val imageTaskNames = mapOf(
  "capture-" to Regex("capture--?\\d+\\.(?:part|png)"),
  "image-" to Regex("image--?\\d+\\.(?:part|avif|bmp|gif|heif|jpg|png|svg|webp)")
)

internal fun pruneAbandonedImageTasks(directory: File, prefix: String) {
  val pattern = imageTaskNames[prefix] ?: return
  val cutoff = minOf(imageTaskProcessStartedAt, System.currentTimeMillis() - TimeUnit.DAYS.toMillis(1))
  directory.listFiles()?.forEach { file ->
    if (!pattern.matches(file.name)) return@forEach
    val modified = file.lastModified()
    if (modified > 0 && modified < cutoff && file.isFile) file.delete()
  }
}

// The writer closes its streams before choosing the final extension. Until it returns, only a .part exists.
internal inline fun writeTemporaryImage(
  directory: File,
  prefix: String,
  checkActive: () -> Unit,
  write: (File) -> String
): File {
  checkActive()
  check(directory.mkdirs() || directory.isDirectory) { "无法创建图片文件。" }
  pruneAbandonedImageTasks(directory, prefix)
  val partial = File.createTempFile(prefix, ".part", directory)
  try {
    val extension = write(partial)
    checkActive()
    val target = File(directory, "${partial.nameWithoutExtension}.$extension")
    // Android rename replaces an existing target. Our unique .part owns this stem while writing,
    // but a completed file from an earlier operation can still have the same stem.
    if (target.exists() || !partial.renameTo(target)) throw IOException("无法完成图片文件。")
    try {
      checkActive()
      return target
    } catch (error: Throwable) {
      target.delete()
      throw error
    }
  } finally {
    partial.delete()
  }
}

// One JS handle owns one operation and its completed file until release.
internal class TemporaryImageOperation {
  @Volatile private var canceled = false
  private var started = false
  private var cancelWork: (() -> Unit)? = null
  private var file: File? = null

  @Synchronized fun start(onCancel: (() -> Unit)? = null) {
    checkActive()
    check(!started) { "图片任务已经开始。" }
    started = true
    cancelWork = onCancel
  }

  fun checkActive() {
    if (canceled) throw IOException("图片任务已取消。")
  }

  @Synchronized fun publish(completed: File) {
    if (canceled) {
      completed.delete()
      throw IOException("图片任务已取消。")
    }
    file = completed
    cancelWork = null
  }

  @Synchronized fun cancel() {
    canceled = true
    cancelWork?.invoke()
    cancelWork = null
  }

  @Synchronized fun release() {
    cancel()
    file?.delete()
    file = null
  }
}

internal class TemporaryImageOperationRegistry(private val missingMessage: String) {
  private val operations = ConcurrentHashMap<String, TemporaryImageOperation>()

  fun create(): String = UUID.randomUUID().toString().also { operations[it] = TemporaryImageOperation() }

  fun cancel(id: String) {
    operations[id]?.cancel()
  }

  fun release(id: String) {
    operations.remove(id)?.release()
  }

  fun releaseAll() {
    operations.values.forEach { it.release() }
    operations.clear()
  }

  fun require(id: String): TemporaryImageOperation = requireNotNull(operations[id]) { missingMessage }

  suspend fun <T> runIo(
    state: TemporaryImageOperation,
    prepare: () -> (() -> Unit)? = { null },
    started: Boolean = false,
    run: suspend (checkActive: () -> Unit) -> Pair<File, T>
  ): T = withContext(Dispatchers.IO) {
    if (!started) state.start(prepare())
    val context = currentCoroutineContext()
    val checkActive = {
      context.ensureActive()
      state.checkActive()
    }
    try {
      checkActive()
      val (file, value) = run(checkActive)
      state.publish(file)
      checkActive()
      value
    } catch (error: Throwable) {
      state.release()
      throw error
    }
  }
}
