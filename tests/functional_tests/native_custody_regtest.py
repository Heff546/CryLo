#!/usr/bin/env python3
"""Disposable native threshold smoke test. Never connects to existing services."""
import argparse
import os
from pathlib import Path
import secrets
import socket
import subprocess
import tempfile
import time
import requests
from requests.auth import HTTPDigestAuth

class RpcError(Exception):
    pass

def require(condition, message):
    if not condition:
        raise RuntimeError(message)

def rpc(port, method, params=None, auth=None):
    with requests.Session() as session:
        session.trust_env = False
        r = session.post("http://127.0.0.1:%d/json_rpc" % port,
                         json={"jsonrpc":"2.0","id":"custody-test","method":method,"params":params or {}},
                         auth=auth, timeout=180)
        r.raise_for_status()
        data = r.json()
    if "error" in data:
        raise RpcError("%s: %s" % (method, data["error"].get("message", "RPC failure")))
    return data["result"]

def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]

def main():
    p = argparse.ArgumentParser()
    p.add_argument("--bin-dir", required=True, type=Path)
    p.add_argument("--parent-netns", required=True)
    a = p.parse_args()
    require(os.readlink("/proc/self/ns/net") != a.parent_netns, "Network namespace isolation required")
    links = subprocess.check_output(["ip","-o","link","show"], text=True).splitlines()
    require(len(links)==1 and links[0].split(":")[1].strip()=="lo", "Only loopback permitted")
    subprocess.run(["ip","link","set","lo","up"], check=True)
    daemon = (a.bin_dir / "CryLo-daemon").resolve(strict=True)
    wallet = (a.bin_dir / "CryLo-wallet-rpc").resolve(strict=True)
    processes = []
    allocated = set()
    def port_once():
        for _ in range(100):
            port = free_port()
            if port not in allocated:
                allocated.add(port)
                return port
        raise RuntimeError('Cannot allocate distinct local ports')
    with tempfile.TemporaryDirectory(prefix="crylo-custody-regtest-") as tmp:
        root=Path(tmp)
        def start(binary, args, name):
            with (root / (name+".log")).open("wb") as log:
                child=subprocess.Popen([str(binary), *args], cwd=root, stdout=log, stderr=subprocess.STDOUT,
                                       env={**{k:v for k,v in os.environ.items() if k not in ("MONERO_RANDOMX_FULL_MEM","SEEDHASH_EPOCH_BLOCKS","SEEDHASH_EPOCH_LAG","RPC_LOGIN")},"HOME":str(root),"XDG_CONFIG_HOME":str(root/"config"),"MONERO_RANDOMX_UMASK":"5"})
            processes.append(child)
            child.test_name = name
            return child
        def wait(child, call):
            for _ in range(120):
                require(child.poll() is None, "%s exited before readiness (code %s)" % (child.test_name, child.returncode))
                try: return call()
                except (requests.RequestException, RpcError): time.sleep(1)
            raise RuntimeError("%s readiness timeout" % child.test_name)
        try:
            dp, pp, zp = port_once(), port_once(), port_once()
            require(len({dp,pp,zp})==3,"Port collision")
            d=start(daemon,["--regtest","--offline","--fixed-difficulty","10","--no-igd",
                 "--p2p-bind-ip","127.0.0.1","--p2p-bind-port",str(pp),"--rpc-bind-ip","127.0.0.1",
                 "--rpc-bind-port",str(dp),"--zmq-rpc-bind-ip","127.0.0.1","--zmq-rpc-bind-port",str(zp),
                 "--rpc-ssl","disabled","--disable-dns-checkpoints","--check-updates","disabled",
                 "--non-interactive","--data-dir",str(root/"chain"),
                 "--log-file",str(root/"daemon-native.log"),"--log-level","*:WARNING,global:INFO,verify:DEBUG,blockchain:DEBUG,cn:INFO,stacktrace:WARNING"],"daemon")
            try:
                info=wait(d,lambda:rpc(dp,"get_info"))
                require(info.get("nettype")=="fakechain" and info.get("offline") is True,"Not offline regtest")
                require(info.get("height")==1,"Fresh chain required")
            except Exception:
                # Only daemon startup diagnostics, before any synthetic wallets
                # or RPC passwords exist. Never print wallet logs or txsets.
                for name in ("daemon.log","daemon-native.log"):
                    log=root/name
                    if log.is_file():
                        with log.open("rb") as stream:
                            stream.seek(max(0,log.stat().st_size-16000))
                            print("DAEMON_STARTUP_DIAGNOSTIC "+name,flush=True)
                            print(stream.read().decode("utf-8",errors="replace"),flush=True)
                raise
            print("OFFLINE_FRESH_REGTEST: PASS",flush=True)
            wallets=[]
            for i in range(6):
                port=port_once()
                folder=root/("wallet-%d"%i);folder.mkdir(mode=0o700)
                password=secrets.token_hex(24)
                auth=HTTPDigestAuth("custodytest",password)
                child=start(wallet,["--wallet-dir",str(folder),"--rpc-bind-ip","127.0.0.1",
                    "--rpc-bind-port",str(port),"--rpc-login","custodytest:"+password,
                    "--rpc-ssl","disabled","--daemon-ssl","disabled","--daemon-address","127.0.0.1:"+str(dp),
                    "--trusted-daemon","--allow-mismatched-daemon-version"],"wallet-%d"%i)
                def call(method,params=None,port=port,auth=auth): return rpc(port,method,params,auth)
                wait(child,lambda:call("get_version"))
                call("create_wallet",{"filename":"synthetic","password":"","language":"English"})
                wallets.append(call)
            funder=wallets[0]; participants=wallets[1:]
            recipient=funder("get_address",{"account_index":0})["address"]
            initial=[w("prepare_multisig",{"enable_multisig_experimental":True})["multisig_info"] for w in participants]
            stage=[w("make_multisig",{"multisig_info":initial,"threshold":3,"password":""}) for w in participants]
            for _ in range(6):
                states=[w("is_multisig") for w in participants]
                if all(s["ready"] for s in states): break
                require(not any(s["ready"] for s in states),"Inconsistent readiness")
                messages=[s["multisig_info"] for s in stage]
                stage=[w("exchange_multisig_keys",{"multisig_info":messages,"password":""}) for w in participants]
            states=[w("is_multisig") for w in participants]
            require(all(s["multisig"] and s["ready"] and s["threshold"]==3 and s["total"]==5 for s in states),"3-of-5 setup failed")
            addresses=[w("get_address",{"account_index":0})["address"] for w in participants]
            require(len(set(addresses))==1 and addresses[0]!=recipient,"Custody address mismatch")
            print("SYNTHETIC_3_OF_5_KEY_EXCHANGE: PASS",flush=True)
            def mine(address,n):
                r=rpc(dp,"generateblocks",{"wallet_address":address,"amount_of_blocks":n,"reserve_size":20,"prev_block":"","starting_nonce":0})
                require(r.get("status")=="OK","Regtest mining failed")
            # Mine enough synthetic outputs and maturity depth for CryLo's longer unlock window.
            mine(addresses[0],40)
            for _ in range(8): mine(recipient,40)
            for w in participants: w("refresh")
            exported=[w("export_multisig_info")["info"] for w in participants]
            for w in participants: w("import_multisig_info",{"info":exported})
            balance=participants[0]("get_balance",{"account_index":0})
            require(balance["unlocked_balance"]>100000000000,"Synthetic custody funds unavailable")
            amount=10000000000
            # Control: ordinary wallet construction on the identical chain.
            # Do not relay; preserve chain state and the multisig test funds.
            funder("refresh")
            control=funder("transfer",{"destinations":[{"address":addresses[0],"amount":amount}],
                "account_index":0,"do_not_relay":True,"get_tx_key":False})
            require(bool(control.get("tx_hash")) and not control.get("multisig_txset"),"Ordinary transaction construction failed")
            print("ORDINARY_TRANSACTION_CONSTRUCTION: PASS",flush=True)
            proposal=participants[0]("transfer",{"destinations":[{"address":recipient,"amount":amount}],
                "account_index":0,"do_not_relay":True,"get_tx_key":False})
            blob=proposal["multisig_txset"]
            require(bool(blob) and not proposal.get("tx_hash"),"Expected incomplete multisig transaction")
            def reject_below_threshold(blob):
                try: participants[2]("submit_multisig",{"tx_data_hex":blob})
                except RpcError as e:
                    require("Not enough signers" in str(e),"Unexpected submission rejection")
                else: raise RuntimeError("Below-threshold submission accepted")
            reject_below_threshold(blob)
            print("ONE_SIGNATURE_SUBMISSION_REJECTED: PASS",flush=True)
            for index in (1,2):
                w=participants[index]
                desc=w("describe_transfer",{"multisig_txset":blob})["desc"]
                require(len(desc)==1,"Expected one transaction")
                row=desc[0]
                require(len(row["recipients"])==1 and row["recipients"][0]["address"]==recipient
                        and row["recipients"][0]["amount"]==amount and row["unlock_time"]==0
                        and row["fee"]>0 and row["amount_in"]==row["amount_out"]+row["fee"]
                        and row["amount_out"]==amount+row["change_amount"]
                        and (row["change_amount"]==0 or row["change_address"]==addresses[0]),
                        "Native construction mismatch")
                signed=w("sign_multisig",{"tx_data_hex":blob})
                blob=signed["tx_data_hex"]
                if index==1:
                    require(not signed.get("tx_hash_list"),"Premature final hash")
                    reject_below_threshold(blob)
                    print("TWO_SIGNATURE_SUBMISSION_REJECTED: PASS",flush=True)
            hashes=signed.get("tx_hash_list",[])
            require(len(hashes)==1,"Threshold final hash missing")
            submitted=participants[2]("submit_multisig",{"tx_data_hex":blob})
            require(submitted["tx_hash_list"]==hashes,"Submitted transaction mismatch")
            mine(recipient,1)
            funder("refresh")
            incoming=funder("get_transfers",{"in":True,"account_index":0}).get("in",[])
            require(any(t["txid"]==hashes[0] and t["amount"]==amount for t in incoming),"Recipient payment not confirmed")
            print("THRESHOLD_PAYMENT_CONFIRMED: PASS",flush=True)
            print("NATIVE_CUSTODY_SMOKE_TEST: PASS",flush=True)
        finally:
            for child in reversed(processes):
                if child.poll() is None: child.terminate()
            for child in reversed(processes):
                try: child.wait(timeout=20)
                except subprocess.TimeoutExpired:
                    child.kill();child.wait()

if __name__=="__main__":
    main()
