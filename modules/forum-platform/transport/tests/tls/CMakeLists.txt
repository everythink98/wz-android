cmake_minimum_required(VERSION 3.22)
project(transport_clienthello_tests LANGUAGES C CXX)

# Standalone: the ordinary session suite uses a synthetic TLS writer. This
# check needs the verified, patched source copy produced by scripts/sources.ps1.
set(BUILD_TESTING OFF CACHE BOOL "Do not build BoringSSL's own test programs")
set(OPENSSL_NO_ASM ON CACHE BOOL "No assembler needed for the memory BIO test")
add_subdirectory("${YT_PATCHED_BSSL}" boringssl EXCLUDE_FROM_ALL)
enable_testing()
add_executable(clienthello_test clienthello_test.cpp)
target_compile_features(clienthello_test PRIVATE cxx_std_20)
target_link_libraries(clienthello_test PRIVATE ssl crypto)
add_test(NAME clienthello_lengths COMMAND clienthello_test lengths)
add_test(NAME clienthello_grease COMMAND clienthello_test grease)
add_test(NAME clienthello_empty_tail COMMAND clienthello_test empty)
