;; Fast Myers diff core for makefun-diff 1.0.0 (byte-exact).
;; runDiff(aPtr, aLen, bPtr, bLen, heap, out) -> runCount | -1 (out of memory).
;;
;; A ids live at aPtr[0..aLen-1] with a sentinel 0 at [aLen]; B ids at
;; bPtr[0..bLen-1] with a sentinel -1 at [bLen]. Real ids are >= 1, so the
;; snake loop `while (A[x] == B[y])` stops exactly at either text's end.
;; heap lays out: prev (W i32s), cur (W), scratch (4*(aLen+bLen)+8 i32s),
;; trace (grows, tcap i32s, starts at 1<<20). W = aLen + bLen + 2.
;; out receives runCount pairs of i32s: (kind, count), kind 0=keep 1=del 2=ins.
;; The forward pass is the reference's greedy Myers with its exact tie-break
;; (deletion wins when both candidates reach the same x) and its exact
;; end-of-text guards; the backtrack re-derives each step from the V trace,
;; so the runs are the reference's runs, not merely a shortest script.

(module
  (memory (export "memory") 1 16384)

  (func (export "runDiff")
    (param $aPtr i32) (param $aLen i32) (param $bPtr i32) (param $bLen i32)
    (param $heap i32) (param $out i32)
    (result i32)
    (local $N i32) (local $M i32) (local $W i32)
    (local $prev i32) (local $cur i32) (local $scratch i32) (local $trace i32)
    (local $tcap i32)
    (local $d i32) (local $j i32) (local $k i32)
    (local $down i32) (local $up i32) (local $nx i32) (local $ny i32)
    (local $canDel i32) (local $canIns i32)
    (local $bPrev i32) (local $bCur i32) (local $tmp i32)
    (local $x i32) (local $y i32) (local $D i32)
    (local $px i32) (local $py i32) (local $postX i32) (local $kind i32)
    (local $keeps i32) (local $sp i32) (local $i i32) (local $cnt i32)
    (local $need i32) (local $have i32) (local $grow i32)

    (local.set $N (local.get $aLen))
    (local.set $M (local.get $bLen))
    (local.set $W (i32.add (i32.add (local.get $aLen) (local.get $bLen)) (i32.const 2)))
    (local.set $prev (local.get $heap))
    (local.set $cur (i32.add (local.get $heap) (i32.mul (local.get $W) (i32.const 4))))
    (local.set $scratch (i32.add (local.get $cur) (i32.mul (local.get $W) (i32.const 4))))
    (local.set $trace
      (i32.add (local.get $scratch)
        (i32.mul
          (i32.add (i32.mul (i32.add (local.get $aLen) (local.get $bLen)) (i32.const 4)) (i32.const 8))
          (i32.const 4))))
    (local.set $tcap (i32.const 2097152))
    (local.set $d (i32.const 0))
    (local.set $D (i32.const -1))

    ;; ---- d = 0: snake from (0,0) on k = 0.
    (local.set $x (i32.const 0))
    (local.set $y (i32.const 0))
    (block $s0
      (loop $snake0
        (br_if $s0
          (i32.ne
            (i32.load (i32.add (local.get $aPtr) (i32.mul (local.get $x) (i32.const 4))))
            (i32.load (i32.add (local.get $bPtr) (i32.mul (local.get $y) (i32.const 4))))))
        (local.set $x (i32.add (local.get $x) (i32.const 1)))
        (local.set $y (i32.add (local.get $y) (i32.const 1)))
        (br $snake0)))
    (i32.store (local.get $cur) (i32.add (local.get $x) (i32.const 1)))
    (i32.store16 (local.get $trace) (i32.add (local.get $x) (i32.const 1)))
    (if (i32.and (i32.eq (local.get $x) (local.get $N)) (i32.eq (local.get $y) (local.get $M)))
      (then (local.set $D (i32.const 0))))

    ;; ---- levels d = 1, 2, ... until the first path reaches both ends.
    (local.set $bPrev (i32.const 0))
    (block $outer
      (br_if $outer (i32.ge_s (local.get $D) (i32.const 0)))
      (loop $dloop
        (local.set $d (i32.add (local.get $d) (i32.const 1)))
        (local.set $tmp (local.get $prev))
        (local.set $prev (local.get $cur))
        (local.set $cur (local.get $tmp))
        (local.set $bCur (i32.add (local.get $bPrev) (local.get $d)))
        ;; ensure the trace holds level d (needs bCur + d + 1 entries)
        (local.set $need (i32.add (i32.add (local.get $bCur) (local.get $d)) (i32.const 1)))
        (if (i32.gt_u (local.get $need) (local.get $tcap))
          (then
            (if (i32.gt_u (local.get $need) (i32.const 268435456))
              (then (return (i32.const -1))))
            (local.set $tcap (i32.add (local.get $need) (local.get $need)))
            (local.set $have (i32.mul (memory.size) (i32.const 65536)))
            (local.set $need (i32.add (local.get $trace) (i32.mul (local.get $tcap) (i32.const 2))))
            (if (i32.gt_u (local.get $need) (local.get $have))
              (then
                (local.set $grow
                  (i32.div_u
                    (i32.add (i32.sub (local.get $need) (local.get $have)) (i32.const 65535))
                    (i32.const 65536)))
                (if (i32.lt_s (memory.grow (local.get $grow)) (i32.const 0))
                  (then (return (i32.const -1))))))))
        (local.set $down (i32.const 0))
        (local.set $j (i32.const 0))
        (block $jdone
          (loop $jloop
            (local.set $k (i32.sub (i32.mul (local.get $j) (i32.const 2)) (local.get $d)))
            (local.set $up (i32.const 0))
            (if (i32.lt_u (local.get $j) (local.get $d))
              (then
                (local.set $up
                  (i32.load (i32.add (local.get $prev) (i32.mul (local.get $j) (i32.const 4)))))))
            ;; guards (the reference's canRemove / canAdd)
            (local.set $canDel
              (i32.and
                (i32.ne (local.get $down) (i32.const 0))
                (i32.le_u (local.get $down) (local.get $N))))
            (local.set $canIns
              (i32.and
                (i32.ne (local.get $up) (i32.const 0))
                (i32.le_u (i32.sub (local.get $up) (local.get $k)) (i32.add (local.get $M) (i32.const 1)))))
            ;; branchless choice: delVal = canDel ? down : -1; insVal = canIns ? up-1 : -1;
            ;; nx = delVal >= insVal ? delVal : insVal (ties go to the deletion, as the reference does)
            (local.get $down)
            (i32.const -1)
            (local.get $canDel)
            (select)
            (local.set $tmp)
            (local.get $up)
            (i32.const 1)
            (i32.sub)
            (i32.const -1)
            (local.get $canIns)
            (select)
            (local.set $nx)
            (local.get $tmp)
            (local.get $nx)
            (local.get $tmp)
            (local.get $nx)
            (i32.ge_s)
            (select)
            (local.set $nx)
            (if (i32.ge_s (local.get $nx) (i32.const 0))
              (then
                (local.set $ny (i32.sub (local.get $nx) (local.get $k)))
                (block $sn
                  (loop $snake
                    (br_if $sn
                      (i32.ne
                        (i32.load (i32.add (local.get $aPtr) (i32.mul (local.get $nx) (i32.const 4))))
                        (i32.load (i32.add (local.get $bPtr) (i32.mul (local.get $ny) (i32.const 4))))))
                    (local.set $nx (i32.add (local.get $nx) (i32.const 1)))
                    (local.set $ny (i32.add (local.get $ny) (i32.const 1)))
                    (br $snake)))
                (i32.store (i32.add (local.get $cur) (i32.mul (local.get $j) (i32.const 4)))
                  (i32.add (local.get $nx) (i32.const 1)))
                (i32.store16
                  (i32.add (local.get $trace) (i32.mul (i32.add (local.get $bCur) (local.get $j)) (i32.const 2)))
                  (i32.add (local.get $nx) (i32.const 1)))
                (if (i32.and (i32.eq (local.get $nx) (local.get $N)) (i32.eq (local.get $ny) (local.get $M)))
                  (then
                    (local.set $D (local.get $d))
                    (br $jdone))))
              (else
                (i32.store (i32.add (local.get $cur) (i32.mul (local.get $j) (i32.const 4))) (i32.const 0))
                (i32.store16
                  (i32.add (local.get $trace) (i32.mul (i32.add (local.get $bCur) (local.get $j)) (i32.const 2)))
                  (i32.const 0))))
            (local.set $down (local.get $up))
            (local.set $j (i32.add (local.get $j) (i32.const 1)))
            (br_if $jloop (i32.le_u (local.get $j) (local.get $d)))))
        (br_if $outer (i32.ge_s (local.get $D) (i32.const 0)))
        (local.set $bPrev (local.get $bCur))
        (br $dloop)))

    ;; ---- backtrack from (N, M) at d = D; $d counts down from D.
    (local.set $x (local.get $N))
    (local.set $y (local.get $M))
    (local.set $sp (i32.const 0))
    (block $btout
      (loop $btloop
        (br_if $btout (i32.lt_s (local.get $d) (i32.const 1)))
        (local.set $k (i32.sub (local.get $x) (local.get $y)))
        (local.set $j (i32.shr_s (i32.add (local.get $k) (local.get $d)) (i32.const 1)))
        (local.set $bPrev
          (i32.div_u (i32.mul (i32.sub (local.get $d) (i32.const 1)) (local.get $d)) (i32.const 2)))
        (local.set $down (i32.const 0))
        (if (i32.gt_u (local.get $j) (i32.const 0))
          (then
            (local.set $down
              (i32.load16_u
                (i32.add (local.get $trace)
                  (i32.mul (i32.add (local.get $bPrev) (i32.sub (local.get $j) (i32.const 1))) (i32.const 2)))))))
        (local.set $up (i32.const 0))
        (if (i32.lt_u (local.get $j) (local.get $d))
          (then
            (local.set $up
              (i32.load16_u
                (i32.add (local.get $trace)
                  (i32.mul (i32.add (local.get $bPrev) (local.get $j)) (i32.const 2)))))))
        (local.set $canDel
          (i32.and
            (i32.ne (local.get $down) (i32.const 0))
            (i32.le_u (local.get $down) (local.get $N))))
        (local.set $canIns
          (i32.and
            (i32.ne (local.get $up) (i32.const 0))
            (i32.le_u (i32.sub (local.get $up) (local.get $k)) (i32.add (local.get $M) (i32.const 1)))))
        (if
          (i32.and (local.get $canDel)
            (i32.or (i32.eqz (local.get $canIns))
              (i32.ge_s (local.get $down) (i32.sub (local.get $up) (i32.const 1)))))
          (then ;; deletion from (down-1, down-k); post-edit (down, down-k)
            (local.set $px (i32.sub (local.get $down) (i32.const 1)))
            (local.set $py (i32.sub (local.get $down) (local.get $k)))
            (local.set $postX (local.get $down))
            (local.set $kind (i32.const 1)))
          (else ;; insertion from (up-1, up-k-2); post-edit (up-1, up-k-1)
            (local.set $px (i32.sub (local.get $up) (i32.const 1)))
            (local.set $py (i32.sub (i32.sub (local.get $up) (local.get $k)) (i32.const 2)))
            (local.set $postX (i32.sub (local.get $up) (i32.const 1)))
            (local.set $kind (i32.const 2))))
        (local.set $keeps (i32.sub (local.get $x) (local.get $postX)))
        (if (i32.gt_s (local.get $keeps) (i32.const 0))
          (then
            (i32.store (i32.add (local.get $scratch) (i32.mul (local.get $sp) (i32.const 8))) (i32.const 0))
            (i32.store (i32.add (i32.add (local.get $scratch) (i32.mul (local.get $sp) (i32.const 8))) (i32.const 4)) (local.get $keeps))
            (local.set $sp (i32.add (local.get $sp) (i32.const 1)))))
        (i32.store (i32.add (local.get $scratch) (i32.mul (local.get $sp) (i32.const 8))) (local.get $kind))
        (i32.store (i32.add (i32.add (local.get $scratch) (i32.mul (local.get $sp) (i32.const 8))) (i32.const 4)) (i32.const 1))
        (local.set $sp (i32.add (local.get $sp) (i32.const 1)))
        (local.set $x (local.get $px))
        (local.set $y (local.get $py))
        (local.set $d (i32.sub (local.get $d) (i32.const 1)))
        (br $btloop)))
    (if (i32.gt_s (local.get $x) (i32.const 0))
      (then
        (i32.store (i32.add (local.get $scratch) (i32.mul (local.get $sp) (i32.const 8))) (i32.const 0))
        (i32.store (i32.add (i32.add (local.get $scratch) (i32.mul (local.get $sp) (i32.const 8))) (i32.const 4)) (local.get $x))
        (local.set $sp (i32.add (local.get $sp) (i32.const 1)))))

    ;; ---- reverse-merge the scratch steps into out, forward order.
    (local.set $cnt (i32.const 0))
    (local.set $i (i32.sub (local.get $sp) (i32.const 1)))
    (block $revout
      (loop $revloop
        (br_if $revout (i32.lt_s (local.get $i) (i32.const 0)))
        (local.set $kind
          (i32.load (i32.add (local.get $scratch) (i32.mul (local.get $i) (i32.const 8)))))
        (local.set $keeps
          (i32.load (i32.add (i32.add (local.get $scratch) (i32.mul (local.get $i) (i32.const 8))) (i32.const 4))))
        (if
          (i32.and (i32.gt_s (local.get $cnt) (i32.const 0))
            (i32.eq
              (i32.load (i32.add (local.get $out) (i32.mul (i32.sub (local.get $cnt) (i32.const 1)) (i32.const 8))))
              (local.get $kind)))
          (then
            (local.set $tmp
              (i32.add
                (i32.load (i32.add (i32.add (local.get $out) (i32.mul (i32.sub (local.get $cnt) (i32.const 1)) (i32.const 8))) (i32.const 4)))
                (local.get $keeps)))
            (i32.store (i32.add (i32.add (local.get $out) (i32.mul (i32.sub (local.get $cnt) (i32.const 1)) (i32.const 8))) (i32.const 4)) (local.get $tmp)))
          (else
            (i32.store (i32.add (local.get $out) (i32.mul (local.get $cnt) (i32.const 8))) (local.get $kind))
            (i32.store (i32.add (i32.add (local.get $out) (i32.mul (local.get $cnt) (i32.const 8))) (i32.const 4)) (local.get $keeps))
            (local.set $cnt (i32.add (local.get $cnt) (i32.const 1)))))
        (local.set $i (i32.sub (local.get $i) (i32.const 1)))
        (br $revloop)))
    (return (local.get $cnt))
  )
)
