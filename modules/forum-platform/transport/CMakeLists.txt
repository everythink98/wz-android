cmake_minimum_required(VERSION 3.22)
project(yuetan_transport LANGUAGES CXX)
if(NOT ANDROID)
  message(FATAL_ERROR "Android NDK required")
endif()
set(YT_SOURCE_ROOT "" CACHE PATH "Checked BoringSSL, nghttp2 and Brotli sources")
set(YT_DEPS "" CACHE PATH "ABI specific static archives")
set(YT_BOOST "" CACHE PATH "Boost headers")
set(libdir "${YT_DEPS}/${ANDROID_ABI}")
add_library(yuetan SHARED core/bindings.cpp core/exchange.cpp core/session.cpp core/dial.cpp
        core/tls.cpp core/h1.cpp core/h2.cpp core/survey.cpp core/proxy.cpp)
target_compile_features(yuetan PRIVATE cxx_std_20)
target_compile_options(yuetan PRIVATE "-ffile-prefix-map=${CMAKE_CURRENT_SOURCE_DIR}=yuetan" "-ffile-prefix-map=${YT_BOOST}=boost" "-ffile-prefix-map=${YT_SOURCE_ROOT}=deps")
target_compile_definitions(yuetan PRIVATE __BIONIC_NO_PAGE_SIZE_MACRO BOOST_ALL_NO_LIB)
target_compile_options(yuetan PRIVATE -Wall -Wextra -Werror -fvisibility=hidden -fvisibility-inlines-hidden -ffunction-sections -fdata-sections)
target_include_directories(yuetan SYSTEM PRIVATE
    "${YT_BOOST}" "${YT_DEPS}/bsrc/include" "${YT_SOURCE_ROOT}/brsrc/c/include"
    "${YT_SOURCE_ROOT}/ngsrc/lib/includes" "${libdir}/ngobj/lib/includes")
target_link_options(yuetan PRIVATE -Wl,--gc-sections -Wl,--exclude-libs,ALL -Wl,-z,max-page-size=16384 -Wl,--no-undefined -Wl,-z,relro,-z,now -Wl,-s)
target_link_libraries(yuetan PRIVATE
    "${libdir}/ngobj/lib/libnghttp2.a" "${libdir}/bobj/libssl.a" "${libdir}/bobj/libcrypto.a"
    "${libdir}/brobj/libbrotlidec.a" "${libdir}/brobj/libbrotlicommon.a")
