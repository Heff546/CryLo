// Standalone test for the optional dedicated Linux signer identity parser and
// trust boundary. Does not create wallets, keys, transactions or a chain.
#include "../../src/wallet/custody_root_signer_identity.h"
#include <cassert>
#include <iostream>
#include <string>
int main()
{
    using namespace crylo_custody;
    assert(parse_root_signer_identity("pi1\n") == "pi1");
    assert(parse_root_signer_identity("pi2\n") == "pi2");
    assert(parse_root_signer_identity("pi3\n") == "pi3");
    assert(parse_root_signer_identity("pc-4\n") == "pc-4");
    assert(parse_root_signer_identity(std::string(128,'a')+"\n").size()==128);
    for (const auto& s : {std::string{},std::string("\n"),std::string("pi1"),std::string("pi1\r\n"),
        std::string("pi1\npi2\n"),std::string("pi1 \n"),std::string("../pi1\n"),
        std::string("pi1\0\n",5),std::string(129,'a')+"\n"})
        assert(parse_root_signer_identity(s).empty());
    struct stat s{}; s.st_uid=0;s.st_mode=S_IFDIR|0755;
    assert(root_identity_directory(s));
    s.st_uid=1000;assert(!root_identity_directory(s));
    s.st_uid=0;s.st_mode=S_IFDIR|0775;assert(!root_identity_directory(s));
    s.st_mode=S_IFREG|0644;s.st_nlink=1;s.st_size=4;
    assert(root_identity_file(s));
    s.st_uid=1000;assert(!root_identity_file(s));s.st_uid=0;
    s.st_mode=S_IFREG|0666;assert(!root_identity_file(s));
    s.st_mode=S_IFLNK|0777;assert(!root_identity_file(s));
    s.st_mode=S_IFREG|0644;s.st_nlink=2;assert(!root_identity_file(s));
    s.st_nlink=1;s.st_size=130;assert(!root_identity_file(s));
    assert(detail::read_identity_fd(-1).empty());
    std::cout << "Root-owned signer identity parser and metadata policy: PASS\n";
}
