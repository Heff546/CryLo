#include "probe.h"
#include "pow.h"
#include <iostream>
int main(int argc,char** argv) {
    try {
        std::string hash;
        if(argc==1)hash=crylo_probe();
        else if(argc==3){CryloPow pow(pow_decode(argv[1]));hash=pow.hash(pow_decode(argv[2]));}
        else return 1;
        if(hash.size()!=64)return 1;
        std::cout<<hash<<std::endl;
        return 0;
    }catch(...){return 1;}
}
