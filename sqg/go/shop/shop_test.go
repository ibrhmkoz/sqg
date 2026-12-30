package shop_test

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"math/big"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/duckdb/duckdb-go/v2"

	"github.com/sqg-dev/sqg/sqg/go/shop"
)

func open(t *testing.T) *sql.DB {
	db, err := sql.Open("duckdb", "")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	for _, migration := range shop.ShopMigrations {
		if _, err := db.Exec(migration.SQL); err != nil {
			t.Fatal(migration.ID, err)
		}
	}
	return db
}

func equal(t *testing.T, got, want any) {
	t.Helper()
	if g, w := fmt.Sprintf("%+v", got), fmt.Sprintf("%+v", want); g != w {
		t.Errorf("got  %s\nwant %s", g, w)
	}
}

func TestInsertThenRead(t *testing.T) {
	ctx, queries := context.Background(), shop.NewShop(open(t))
	placedAt := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)

	_, err := queries.InsertOrder(ctx, shop.InsertOrderParams{
		ID: 7, Customer: "Ayse", Tags: []string{"gift", "rush"}, PlacedAt: placedAt,
		Receipt: `{"number": 9007199254740993, "paid": true, "lines": [{"sku": "A1", "price": 5}], "prices": {"red": 3}, "added_later": 1}`,
	})
	if err != nil {
		t.Fatal(err)
	}

	order, err := queries.GetOrder(ctx, 7)
	if err != nil {
		t.Fatal(err)
	}
	equal(t, order.ID, 7)
	equal(t, order.Customer, "Ayse")
	equal(t, order.Note, sql.Null[string]{})
	equal(t, order.Tags, []string{"gift", "rush"})
	equal(t, order.Total, "12.5")
	equal(t, order.PlacedAt.V, placedAt)

	count, err := queries.CountOrders(ctx)
	if err != nil {
		t.Fatal(err)
	}
	equal(t, count, 1)

	// float64 would turn the last digit into 2. Coupon and discount are missing here.
	// They are missing in some sample rows too, so the generated type allows it.
	receipts, err := queries.Receipts(ctx)
	if err != nil {
		t.Fatal(err)
	}
	equal(t, receipts, []shop.ReceiptsRow{{ID: 7, Receipt: shop.ReceiptsRowReceipt{
		Number: 9007199254740993,
		Paid:   true,
		Lines:  []shop.ReceiptsRowReceiptLines{{Sku: "A1", Price: 5}},
		Prices: map[string]int64{"red": 3},
	}}})
}

func TestBrokenJSON(t *testing.T) {
	ctx := context.Background()
	for _, test := range []struct{ name, receipt, want string }{
		{"good", `{"number": 1, "paid": true, "lines": [], "prices": {}}`, ""},
		{"empty", `{}`, `JSON field "number": key is missing`},
		{"null document", `null`, "got NULL"},
		{"list instead of object", `[]`, "got []interface {}, code was generated for map[string]interface {}"},
		{"key is null", `{"number": null, "paid": true, "lines": [], "prices": {}}`, `JSON field "number": got NULL`},
		{"decimal in an integer", `{"number": 3.5, "paid": true, "lines": [], "prices": {}}`, `JSON field "number": got 3.5, code was generated for int64`},
		{"text in an integer", `{"number": "3", "paid": true, "lines": [], "prices": {}}`, `JSON field "number": got string`},
		{"integer in a text", `{"number": 1, "coupon": 7, "paid": true, "lines": [], "prices": {}}`, `JSON field "coupon": got json.Number, code was generated for string`},
		{"key missing in a list", `{"number": 1, "paid": true, "lines": [{"sku": "A1", "price": 1}, {"price": 2}], "prices": {}}`, `item 1: JSON field "sku": key is missing`},
		{"integer rounded by float64", `{"number": 1, "paid": true, "lines": [{"sku": "A1", "price": 9007199254740993}], "prices": {}}`, "9007199254740993 does not fit in float64 exactly"},
		{"wrong map value", `{"number": 1, "paid": true, "lines": [], "prices": {"red": "x"}}`, `JSON key "red": got string`},
	} {
		t.Run(test.name, func(t *testing.T) {
			queries := shop.NewShop(open(t))
			if _, err := queries.InsertOrder(ctx, shop.InsertOrderParams{ID: 1, Customer: "Ayse", Receipt: test.receipt}); err != nil {
				t.Fatal(err)
			}
			_, err := queries.Receipts(ctx)
			t.Log(err)
			if test.want == "" {
				if err != nil {
					t.Fatal(err)
				}
				return
			}
			if err == nil || !strings.Contains(err.Error(), test.want) {
				t.Errorf("got %v, want %s", err, test.want)
			}
		})
	}
}

func TestSum(t *testing.T) {
	ctx, db := context.Background(), open(t)
	queries := shop.NewShop(db)
	if _, err := db.Exec("INSERT INTO orders (id, customer) VALUES (9223372036854775806, 'Ayse'), (1, 'Ceren')"); err != nil {
		t.Fatal(err)
	}
	total, err := queries.TotalQuantity(ctx)
	if err != nil {
		t.Fatal(err)
	}
	equal(t, total, int64(9223372036854775807))

	if _, err := db.Exec("INSERT INTO orders (id, customer) VALUES (2, 'Deniz')"); err != nil {
		t.Fatal(err)
	}
	_, err = queries.TotalQuantity(ctx)
	if err == nil || !strings.Contains(err.Error(), "9223372036854775809 does not fit in int64") {
		t.Errorf("got %v, want an overflow error", err)
	}
	exact, err := queries.ExactTotal(ctx)
	if err != nil {
		t.Fatal(err)
	}
	equal(t, exact.String(), "9223372036854775809")
}

func TestEach(t *testing.T) {
	ctx, db := context.Background(), open(t)
	queries := shop.NewShop(db)
	if _, err := db.Exec(`INSERT INTO orders (id, customer, receipt)
		SELECT i, 'Ayse', CASE WHEN i = 3 THEN '{}' ELSE '{"number": 1, "paid": true, "lines": [], "prices": {}}' END FROM range(5) t(i)`); err != nil {
		t.Fatal(err)
	}

	var ids []int64
	var last error
	for row, err := range queries.EachReceipts(ctx) {
		if err != nil {
			last = err
			continue
		}
		ids = append(ids, row.ID)
	}
	equal(t, ids, []int64{0, 1, 2})
	if last == nil || !strings.Contains(last.Error(), "key is missing") {
		t.Errorf("got %v, want the error of row 3", last)
	}

	// A loop that stops early must give its connection back.
	db.SetMaxOpenConns(1)
	for row, err := range queries.EachReceipts(ctx) {
		if err != nil {
			t.Fatal(err)
		}
		equal(t, row.ID, 0)
		break
	}
	if err := db.PingContext(ctx); err != nil {
		t.Fatal(err)
	}
	equal(t, db.Stats().InUse, 0)
}

func TestOneWithoutRows(t *testing.T) {
	queries := shop.NewShop(open(t))
	_, err := queries.GetOrder(context.Background(), 404)
	if !errors.Is(err, sql.ErrNoRows) {
		t.Fatal(err)
	}
}

func TestWorksInsideTransaction(t *testing.T) {
	ctx, db := context.Background(), open(t)
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := shop.NewShop(tx).InsertOrder(ctx, shop.InsertOrderParams{ID: 1, Customer: "Ayse", Receipt: "{}"}); err != nil {
		t.Fatal(err)
	}
	if err := tx.Rollback(); err != nil {
		t.Fatal(err)
	}
	count, err := shop.NewShop(db).CountOrders(ctx)
	if err != nil {
		t.Fatal(err)
	}
	equal(t, count, 0)
}

func TestNested(t *testing.T) {
	row, err := shop.NewShop(open(t)).Nested(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	equal(t, row.Address.City, "Izmir")
	equal(t, row.Address.Geo, shop.NestedRowAddressGeo{Lat: 38.4})
	equal(t, len(row.Lines), 2)
	equal(t, row.Lines[0].V.Sku, "A1")
	equal(t, row.Lines[1].Valid, false)
	equal(t, row.Sizes["red"][1], 2)
	equal(t, row.Grid[1][1], 3)
	equal(t, len(row.Fixed), 3)
	equal(t, row.Floors["home"].Floor, 3)
	equal(t, row.Floors["home"].Note.Valid, false)
}

func TestScalars(t *testing.T) {
	row, err := shop.NewShop(open(t)).Scalars(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	huge, _ := new(big.Int).SetString("170141183460469231731687303715884105727", 10)
	equal(t, row.U64, uint64(18446744073709551615))
	equal(t, row.Huge, huge)
	equal(t, row.Price.String(), "1.5")
	equal(t, row.Bytes, []byte("ab"))
	equal(t, row.Bits, "101")
	equal(t, row.Day, time.Date(2026, 1, 2, 0, 0, 0, 0, time.UTC))
	equal(t, row.Span, duckdb.Interval{Days: 1})
	equal(t, row.UserID.String(), "00000000-0000-0000-0000-000000000001")
	equal(t, row.Ids[0].String(), "00000000-0000-0000-0000-000000000002")
	equal(t, row.Status, "paid")
	equal(t, row.Choice.Value, 2)
}

func TestParameters(t *testing.T) {
	ctx, queries := context.Background(), shop.NewShop(open(t))
	for id, customer := range []string{"Ayse", "Burak", "Ceren"} {
		if _, err := queries.InsertOrder(ctx, shop.InsertOrderParams{ID: int64(id), Customer: customer, Receipt: "{}"}); err != nil {
			t.Fatal(err)
		}
	}

	everyone, err := queries.OptionalFilter(ctx, shop.OptionalFilterParams{})
	if err != nil {
		t.Fatal(err)
	}
	equal(t, len(everyone), 3)

	some, err := queries.OptionalFilter(ctx, shop.OptionalFilterParams{Customers: []string{"Ayse", "Ceren"}, Minimum: big.NewInt(1)})
	if err != nil {
		t.Fatal(err)
	}
	equal(t, some, []string{"Ceren"})

	// nil means no filter. An empty list means nobody.
	nobody, err := queries.OptionalFilter(ctx, shop.OptionalFilterParams{Customers: []string{}})
	if err != nil {
		t.Fatal(err)
	}
	equal(t, len(nobody), 0)

	text, err := queries.SameTwice(ctx, shop.SameTwiceParams{Word: "x", Other: "-"})
	if err != nil {
		t.Fatal(err)
	}
	equal(t, text, "x-x")

	tick, err := queries.Backtick(ctx)
	if err != nil {
		t.Fatal(err)
	}
	equal(t, tick, "`")
}

// The files below differ from the file the code was generated from.
func TestChangedFile(t *testing.T) {
	ctx, queries := context.Background(), shop.NewShop(open(t))
	for _, test := range []struct{ name, csv, want string }{
		{"same", "name,total\nshown,3\n", ""},
		{"column missing", "name\nshown\n", `query returns columns ["name"], code was generated for ["name" "total"]`},
		{"column added", "name,total,extra\nshown,3,4\n", `code was generated for ["name" "total"]`},
		{"columns swapped", "total,name\n3,shown\n", `query returns columns ["total" "name"]`},
		{"type changed", "name,total\nshown,3.5\n", "got float64, code was generated for int64"},
		{"value missing", "name,total\nshown,3\nremoved,\n", "got NULL, write null for this value under result:"},
	} {
		t.Run(test.name, func(t *testing.T) {
			// The quote checks escaping of file sources.
			path := filepath.Join(t.TempDir(), "it's.csv")
			if err := os.WriteFile(path, []byte(test.csv), 0o600); err != nil {
				t.Fatal(err)
			}
			rows, err := queries.ReadEvents(ctx, path)
			t.Log(err)
			if test.want == "" {
				if err != nil {
					t.Fatal(err)
				}
				equal(t, rows, []shop.ReadEventsRow{{Name: "shown", Total: 3}})
				if _, err := queries.SourceEvents(ctx, path); err != nil {
					t.Fatal(err)
				}
				return
			}
			if err == nil || !strings.Contains(err.Error(), test.want) {
				t.Fatalf("got %v, want %s", err, test.want)
			}
		})
	}
}
