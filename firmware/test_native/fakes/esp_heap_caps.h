#pragma once

#include <cstdlib>

constexpr int MALLOC_CAP_SPIRAM = 1;
constexpr int MALLOC_CAP_8BIT = 2;
inline void* heap_caps_malloc(std::size_t size, int) { return std::malloc(size); }
inline void heap_caps_free(void* p) { std::free(p); }
