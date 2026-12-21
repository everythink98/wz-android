package com.wz.reader

import com.facebook.react.bridge.Promise
import java.lang.reflect.Proxy

// React Native overloads reject(). Keep the method and the complete argument list for each callback.
internal fun observePromise(observe: (method: String, args: List<Any?>) -> Unit): Promise =
  Proxy.newProxyInstance(Promise::class.java.classLoader, arrayOf(Promise::class.java)) { _, method, args ->
    observe(method.name, args.orEmpty().toList())
    null
  } as Promise
