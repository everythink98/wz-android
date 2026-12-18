package com.wz.reader

import android.os.Trace
import java.io.File
import java.io.FileDescriptor
import java.io.FileOutputStream
import java.nio.file.Files
import java.nio.file.StandardCopyOption

internal fun pendingWrite(file: File) = File(file.parentFile, file.name + ".pending")

// The owner serializes writers for this path. A failed file sync must never
// replace the previous committed value.
internal fun atomicFileWrite(
  file: File,
  bytes: ByteArray,
  trace: String,
  sync: (FileDescriptor) -> Unit = FileDescriptor::sync,
  rename: (File, File) -> Unit = { source, target ->
    Files.move(source.toPath(), target.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
  }
) {
  val pending = pendingWrite(file)
  try {
    FileOutputStream(pending).use { stream ->
      stream.write(bytes)
      Trace.beginSection(trace)
      try { sync(stream.fd) } finally { Trace.endSection() }
    }
    rename(pending, file)
  } catch (error: Throwable) {
    pending.delete()
    throw error
  }
}
