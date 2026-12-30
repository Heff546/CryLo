#include "probe.h"
#include <iostream>
int main() {
    auto hash = crylo_probe();
    if (hash.size() != 64) return 1;
    std::cout << hash << std::endl;
}
