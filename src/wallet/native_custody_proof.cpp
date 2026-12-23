// CryLo testnet native custody proof utility.
// Derived from the prior reviewed native-final-binding integration fixture.
// Offline verification only; no wallet file, key generation, signing, relay,
// network client or production approval. Sensitive inputs/outputs use private
// stdin/stdout. Never invoke with a spend key or log its output.
#include "wallet/wallet2.h"
#include "cryptonote_basic/cryptonote_format_utils.h"
#include "cryptonote_basic/cryptonote_basic_impl.h"
#include "ringct/rctSigs.h"
#include "ringct/rctOps.h"
#include "device/device.hpp"
#include "serialization/binary_archive.h"
#include "string_tools.h"

#include <rapidjson/document.h>
#include "common/base58.h"
#include "cryptonote_config.h"
#include "cryptonote_basic/tx_extra.h"
#include <cstring>
#include <openssl/crypto.h>
#include <sys/resource.h>

#include <iostream>
#include <stdexcept>
#include <set>
#include <limits>

using namespace cryptonote;

static void require(bool valid) {
    if (!valid)
        throw std::runtime_error("Verification rejected");
}

static std::string line() {
    std::string s;
    require(static_cast<bool>(std::getline(std::cin,s)));
    require(!s.empty() && s.size() <= 8000000);
    return s;
}

// Keep native and JavaScript readers on one unambiguous JSON document.
static void require_unique_fields(const rapidjson::Value& v, unsigned depth=0) {
    require(depth <= 32);
    if (v.IsObject()) {
        std::set<std::string> keys;
        for (auto i=v.MemberBegin(); i!=v.MemberEnd(); ++i) {
            const std::string name(i->name.GetString(),i->name.GetStringLength());
            require(name.find('\0')==std::string::npos);
            require(keys.insert(name).second);
            require_unique_fields(i->value,depth+1);
        }
    } else if (v.IsArray()) {
        for (const auto& item:v.GetArray())
            require_unique_fields(item,depth+1);
    } else if (v.IsString()) {
        const std::string value(v.GetString(),v.GetStringLength());
        require(value.find('\0')==std::string::npos);
    }
}

static std::string str(const rapidjson::Value& v) {
    require(v.IsString());
    return std::string(v.GetString(),v.GetStringLength());
}

static uint64_t number(const rapidjson::Value& v) {
    const auto s = str(v);

    require(!s.empty() && s.size() <= 20);
    require(s.find_first_not_of("0123456789")
            == std::string::npos);

    size_t end = 0;
    const auto n = std::stoull(s,&end);

    require(end == s.size());
    require(std::to_string(n) == s);

    return n;
}

template<class T>
static std::string hex(const T& value) {
    return epee::string_tools::pod_to_hex(value);
}


static void verify_zero_payment_id(
    const transaction& tx,
    const std::string& recipient,
    const std::string& proof)
{
    std::vector<tx_extra_field> fields;

    require(parse_tx_extra(tx.extra,fields));

    unsigned int primary_count=0;
    unsigned int additional_count=0;
    unsigned int nonce_count=0;

    crypto::hash8 encrypted{};

    for (const auto& field:fields) {

        if (boost::get<tx_extra_pub_key>(&field)) {
            require(++primary_count==1);
        }
        else if (
            boost::get<tx_extra_additional_pub_keys>(&field)
        ) {
            require(++additional_count==1);
        }
        else if (
            const auto* nonce=
                boost::get<tx_extra_nonce>(&field)
        ) {
            require(++nonce_count==1);

            // Only the native encrypted short ID is accepted.
            require(
                get_encrypted_payment_id_from_tx_extra_nonce(
                    nonce->nonce,encrypted
                )
            );
        }
        else {
            require(
                boost::get<tx_extra_padding>(&field)!=nullptr
            );
        }
    }

    require(primary_count==1);

    // A transaction with no payment ID is permitted.
    if (!nonce_count)
        return;

    address_parse_info address{};

    require(get_account_address_from_str(
        address,TESTNET,recipient
    ));

    require(!address.has_payment_id);
    require(proof.rfind("OutProofV2",0)==0);

    crypto::public_key shared{};
    crypto::signature signature{};

    const size_t pk_size=tools::base58::encode(
        std::string(sizeof(shared),'\0')
    ).size();

    const size_t sig_size=tools::base58::encode(
        std::string(sizeof(signature),'\0')
    ).size();

    require(proof.size()>=10+pk_size+sig_size);

    std::string shared_bytes,signature_bytes;

    require(tools::base58::decode(
        proof.substr(10,pk_size),shared_bytes
    ));

    require(tools::base58::decode(
        proof.substr(10+pk_size,sig_size),
        signature_bytes
    ));

    require(shared_bytes.size()==sizeof(shared));
    require(signature_bytes.size()==sizeof(signature));

    std::memcpy(
        &shared,shared_bytes.data(),sizeof(shared)
    );

    std::memcpy(
        &signature,signature_bytes.data(),sizeof(signature)
    );

    const auto txid=get_transaction_hash(tx);

    std::string message(
        reinterpret_cast<const char*>(&txid),
        sizeof(txid)
    );

    message+="crylo-custody-prepared-v1";

    crypto::hash proof_hash{};

    crypto::cn_fast_hash(
        message.data(),message.size(),proof_hash
    );

    const auto public_key=get_tx_pub_key_from_extra(tx);

    boost::optional<crypto::public_key> spend;

    if (address.is_subaddress)
        spend=address.address.m_spend_public_key;

    // Independently verify the primary recipient proof.
    require(crypto::check_tx_proof(
        proof_hash,
        public_key,
        address.address.m_view_public_key,
        spend,
        shared,
        signature,
        2
    ));

    crypto::key_derivation derivation{};

    require(crypto::generate_key_derivation(
        shared,rct::rct2sk(rct::I),derivation
    ));

    static_assert(sizeof(derivation)==32,
                  "Unexpected derivation size");

    char data[33];

    std::memcpy(data,&derivation,32);

    data[32]=config::HASH_KEY_ENCRYPTED_PAYMENT_ID;

    crypto::hash hash{};

    crypto::cn_fast_hash(data,sizeof(data),hash);

    // Decryption of the native dummy ID must produce zero.
    require(std::memcmp(encrypted.data,hash.data,8)==0);
}

int main(int argc,char** argv) {
    try {
        const struct rlimit no_core={0,0};
        require(setrlimit(RLIMIT_CORE,&no_core)==0);
        require(argc == 2);

        const std::string mode = argv[1];

        if (mode == "identity") {
            std::cout << "CRYLO_NATIVE_CUSTODY_PROOF_TESTNET_V1\n";
            return 0;
        }
        require(mode == "prepared" || mode == "bind" ||
                mode == "intermediate" || mode == "final");

        const auto evidence = line();

        rapidjson::Document p;
        require(evidence.find('\0')==std::string::npos);
        p.Parse(evidence.data(),evidence.size());

        require(!p.HasParseError() && p.IsObject());
        require_unique_fields(p);

        blobdata blob;

        require(epee::string_tools::parse_hexstr_to_binbuff(
            str(p["unsignedNativeTransaction"]),blob
        ));

        transaction tx;

        require(parse_and_validate_tx_from_blob(blob,tx));
        require(tx_to_blob(tx) == blob);

        require(tx.version == 2);
        require(tx.unlock_time == 0);
        require(tx.rct_signatures.type ==
            rct::RCTTypeBulletproofPlus_FullCommit);

        require(tx.rct_signatures.txnFee ==
            number(p["feeAtomic"]));

        const auto prefix = get_transaction_prefix_hash(tx);

        require(hex(prefix) ==
            str(p["transactionPrefixDigest"]));

        auto& rv = tx.rct_signatures;

        rv.message = rct::hash2rct(prefix);
        rv.mixRing.clear();

        const auto& sources = p["sources"];

        require(sources.IsArray());
        require(sources.Size() == tx.vin.size());
        require(!tx.vin.empty());

        std::set<std::string> images;

        uint64_t input_total = 0;

        for (size_t i=0;i<tx.vin.size();++i) {

            const auto& source = sources[i];

            const auto* input =
                boost::get<txin_to_key>(&tx.vin[i]);

            require(input != nullptr);

            require(hex(input->k_image) ==
                str(source["keyImage"]));

            require(images.insert(
                hex(input->k_image)
            ).second);

            require(input->amount ==
                number(source["denominationAtomic"]));

            const auto amount = number(source["amountAtomic"]);

            require(amount > 0);
            require(amount <=
                std::numeric_limits<uint64_t>::max()-input_total);

            input_total += amount;

            const auto& ring = source["ring"];

            require(ring.IsArray() && ring.Size()==22);
            require(input->key_offsets.size()==22);

            require(source["realOutput"].IsUint64());
            require(source["realOutput"].GetUint64()<22);

            rct::ctkeyV members;

            uint64_t absolute = 0;

            for (size_t j=0;j<22;++j) {

                const auto relative = input->key_offsets[j];

                require(j==0 || relative>0);
                require(relative <=
                    std::numeric_limits<uint64_t>::max()-absolute);

                absolute += relative;

                require(ring[j].IsArray());
                require(ring[j].Size()==3);

                require(absolute==number(ring[j][0]));

                rct::ctkey member{};

                require(epee::string_tools::hex_to_pod(
                    str(ring[j][1]),member.dest
                ));

                require(epee::string_tools::hex_to_pod(
                    str(ring[j][2]),member.mask
                ));

                members.push_back(member);
            }

            rv.mixRing.push_back(members);
        }

        require(hex(rct::get_pre_mlsag_hash(
            rv,hw::get_device("default")
        )) == str(p["nativeSigningDigest"]));

        require(rct::verRctSemanticsSimple(rv));

        require(p["destinations"].IsArray());
        require(p["destinations"].Size()==1);

        const auto& destination=p["destinations"][0];
        const auto& change=p["change"];

        const auto sent=number(destination["amountAtomic"]);
        const auto returned=number(change["amountAtomic"]);
        const auto fee=number(p["feeAtomic"]);

        // This disposable verification covers ordinary
        // two-output transactions with positive change.
        require(sent>0 && returned>0 && fee>0);
        require(tx.vout.size()==2);

        require(sent<=input_total);
        require(returned<=input_total-sent);
        require(fee==input_total-sent-returned);

        require(str(change["address"])==
            str(p["walletAddress"]));

        require(str(destination["address"])!=
            str(change["address"]));

        tools::wallet2 verifier(TESTNET,1,true);

        const auto verify_output =
            [&](const rapidjson::Value& output,
                const std::string& proof,uint64_t expected) {

                address_parse_info address{};

                require(get_account_address_from_str(
                    address,TESTNET,str(output["address"])
                ));

                require(!address.has_payment_id);

                require(
                    proof.rfind("OutProofV2",0)==0 ||
                    proof.rfind("InProofV2",0)==0
                );

                uint64_t received=0;

                require(verifier.check_tx_proof(
                    tx,address.address,address.is_subaddress,
                    "crylo-custody-prepared-v1",
                    proof,received
                ));

                require(received==expected);
            };

        verify_output(
            destination,str(p["recipientProof"]),sent
        );

        verify_output(
            change,str(p["changeProof"]),returned
        );

        verify_zero_payment_id(
            tx,
            str(destination["address"]),
            str(p["recipientProof"])
        );


        if (mode=="bind" || mode=="intermediate" || mode=="final") {

            address_parse_info source_address{};

            require(get_account_address_from_str(
                source_address,TESTNET,str(p["walletAddress"])
            ));

            // Locally held multisig view key only. Never display or persist it.
            crypto::secret_key view_key;
            auto view=line();

            const bool view_ok = view.size()==64 &&
                epee::wipeable_string(
                    view.data(),view.size()
                ).hex_to_pod(unwrap(unwrap(view_key)));
            OPENSSL_cleanse(&view[0],view.size());
            require(view_ok);

            crypto::public_key view_public;

            require(crypto::secret_key_to_public_key(
                view_key,view_public
            ));

            require(view_public==
                source_address.address.m_view_public_key);

            tools::wallet2 reader(TESTNET,1,true);

            reader.get_account().create_from_viewkey(
                source_address.address,view_key
            );

            std::string encrypted;

            require(epee::string_tools::parse_hexstr_to_binbuff(
                line(),encrypted
            ));

            const std::string magic =
                "CryLoChain multisig unsigned tx set\001";

            require(encrypted.rfind(magic,0)==0);

            const auto plaintext =
                reader.decrypt_with_view_secret_key(
                    encrypted.substr(magic.size())
                );

            tools::wallet2::multisig_tx_set set;

            binary_archive<false> ar{
                epee::strspan<std::uint8_t>(plaintext)
            };

            require(::serialization::serialize(ar,set));
            require(::serialization::check_stream_state(ar));

            const size_t expected_signers =
                mode=="final" ? 3 : mode=="intermediate" ? 2 : 1;
            require(set.m_signers.size()==expected_signers);
            // Only public signing identities, for private local IPC and
            // comparison with the independently enrolled native roster.
            std::set<std::string> signer_keys;
            for (const auto& signer:set.m_signers)
                require(signer_keys.insert(hex(signer)).second);
            const auto print_signers = [&]() {
                bool first=true;
                for (const auto& signer:signer_keys) {
                    if (!first) std::cout << ",";
                    std::cout << signer;
                    first=false;
                }
                std::cout << "\n";
            };
            require(set.m_ptx.size()==1);

            const auto& pending=set.m_ptx.front();

            require(!pending.multisig_sigs.empty());

            // Exact native bytes, not an approximation
            // or a comparison of reported amounts.
            if(mode=="bind")
                require(tx_to_blob(pending.tx)==blob);

            require(pending.fee==fee);
            require(pending.change_dts.amount==returned);

            const auto& native_sources =
                pending.construction_data.sources;

            require(native_sources.size()==sources.Size());

            std::set<std::string> matched;

            for (const auto& native_source:native_sources) {

                require(native_source.outputs.size()==22);
                require(native_source.real_output<22);

                const auto image =
                    hex(native_source.multisig_kLRki.ki);

                require(matched.insert(image).second);

                const rapidjson::Value* selected=nullptr;

                for (const auto& source:sources.GetArray())
                    if (str(source["keyImage"])==image)
                        selected=&source;

                require(selected!=nullptr);

                require(native_source.amount==
                    number((*selected)["amountAtomic"]));

                require(native_source.real_output==
                    (*selected)["realOutput"].GetUint64());

                const auto& real =
                    native_source.outputs[native_source.real_output];

                require(rct::commit(
                    native_source.amount,native_source.mask
                )==real.second.mask);

                for (size_t j=0;j<22;++j) {

                    const auto& native_member=native_source.outputs[j];
                    const auto& member=(*selected)["ring"][j];

                    require(native_member.first==number(member[0]));
                    require(hex(native_member.second.dest)==str(member[1]));
                    require(hex(native_member.second.mask)==str(member[2]));
                }
            }

            if(mode=="intermediate" || mode=="final"){

                const auto final_blob=
                    tx_to_blob(pending.tx);

                transaction final_tx;

                require(parse_and_validate_tx_from_blob(
                    final_blob,final_tx
                ));

                require(tx_to_blob(final_tx)==final_blob);

                require(final_tx.version==tx.version);
                require(final_tx.unlock_time==0);

                const auto final_prefix=
                    get_transaction_prefix_hash(final_tx);

                require(final_prefix==prefix);

                auto& final_rv=final_tx.rct_signatures;

                require(final_rv.type==rv.type);
                require(final_rv.txnFee==fee);

                // Preserve the original verified ring
                // commitments and pseudo-output commitments.
                require(final_rv.p.pseudoOuts==
                    rv.p.pseudoOuts);

                final_rv.message=
                    rct::hash2rct(final_prefix);

                final_rv.mixRing=rv.mixRing;

                require(final_rv.p.CLSAGs.size()==
                    final_tx.vin.size());

                for(size_t i=0;i<final_tx.vin.size();++i){

                    const auto* key=boost::get<txin_to_key>(
                        &final_tx.vin[i]
                    );

                    require(key!=nullptr);

                    final_rv.p.CLSAGs[i].I=
                        rct::ki2rct(key->k_image);
                }

                require(hex(rct::get_pre_mlsag_hash(
                    final_rv,hw::get_device("default")
                ))==str(p["nativeSigningDigest"]));

                // Existing native consensus cryptography.
                // Both amount commitments and full signatures
                // must verify before releasing final bytes.
                require(rct::verRctSemanticsSimple(
                    final_rv
                ));

                // Intermediate stage has not yet produced a complete
                // threshold signature. Reconstruct and verify the same
                // unsigned native construction; full signature verification
                // is mandatory only at the final stage.
                if(mode=="intermediate"){
                    std::cout << "INTERMEDIATE_NATIVE_TESTNET_BOUND_V1\n";
                    print_signers();
                    return 0;
                }
                require(rct::verRctNonSemanticsSimple(
                    final_rv
                ));

                const auto check_final_output=
                    [&](const rapidjson::Value& output,
                        uint64_t expected){

                    address_parse_info address{};

                    require(get_account_address_from_str(
                        address,TESTNET,str(output["address"])
                    ));

                    require(!address.has_payment_id);

                    const std::string message=
                        "crylo-custody-final-v1";

                    const auto proof=verifier.get_tx_proof(
                        final_tx,
                        pending.tx_key,
                        pending.additional_tx_keys,
                        address.address,
                        address.is_subaddress,
                        message
                    );

                    uint64_t received=0;

                    require(verifier.check_tx_proof(
                        final_tx,
                        address.address,
                        address.is_subaddress,
                        message,proof,received
                    ));

                    require(received==expected);
                };

                check_final_output(destination,sent);
                check_final_output(change,returned);

                // Private local IPC only.
                // Never print these transaction bytes
                // directly to the integration log.
                std::cout
                    << "FINAL_NATIVE_TESTNET_VERIFIED_V1\n"
                    << hex(get_transaction_hash(final_tx))
                    << "\n"
                    << epee::string_tools::buff_to_hex_nodelimer(
                        final_blob
                    )
                    << "\n";
                print_signers();

                return 0;
            }
            std::cout << "INITIAL_NATIVE_TESTNET_BOUND_V1\n";
            print_signers();
            return 0;
        }

        std::cout << "PREPARED_NATIVE_TESTNET_VERIFIED_V1\n";

        return 0;

    } catch (...) {
        std::cerr << "NATIVE PREPARED VERIFICATION REJECTED\n";
        return 1;
    }
}

