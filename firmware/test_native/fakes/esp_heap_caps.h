#pragma once

#include <cstdlib>

constexpr int MALLOC_CAP_SPIRAM = 1;
constexpr int MALLOC_CAP_8BIT = 2;
constexpr int MALLOC_CAP_INTERNAL = 4;
constexpr int MALLOC_CAP_DMA = 8;
inline unsigned heap_caps_get_largest_free_block(int) { return 0; }
inline void* heap_caps_malloc(std::size_t size, int) { return std::malloc(size); }
inline void heap_caps_free(void* p) { std::free(p); }
