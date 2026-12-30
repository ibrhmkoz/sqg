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
		Receipt: `{"number": 9007199254740993, "shop": "Izmir"}`,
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
	equal(t, order.Tags, []sql.Null[string]{{V: "gift", Valid: true}, {V: "rush", Valid: true}})
	equal(t, order.Total.V, "12.5")
	equal(t, order.PlacedAt.V, placedAt)

	count, err := queries.CountOrders(ctx)
	if err != nil {
		t.Fatal(err)
	}
	equal(t, count, sql.Null[int64]{V: 1, Valid: true})

	// float64 would turn the last digit into 2.
	receipts, err := queries.Receipts(ctx)
	if err != nil {
		t.Fatal(err)
	}
	equal(t, receipts, []shop.ReceiptsRow{{ID: 7, Receipt: shop.Receipt{Number: 9007199254740993, Shop: "Izmir"}}})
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
	equal(t, count.V, 0)
}

func TestNested(t *testing.T) {
	row, err := shop.NewShop(open(t)).Nested(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	equal(t, row.Address.V.City.V, "Izmir")
	equal(t, row.Address.V.Geo.V, shop.NestedRowAddressGeo{Lat: sql.Null[float64]{V: 38.4, Valid: true}})
	equal(t, len(row.Lines), 2)
	equal(t, row.Lines[0].V.Sku.V, "A1")
	equal(t, row.Lines[1].Valid, false)
	equal(t, row.Sizes["red"][1].V, 2)
	equal(t, row.Grid[1][1].V, 3)
	equal(t, len(row.Fixed), 3)
	equal(t, row.Floors["home"].V.Floor.V, 3)
}

func TestScalars(t *testing.T) {
	row, err := shop.NewShop(open(t)).Scalars(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	huge, _ := new(big.Int).SetString("170141183460469231731687303715884105727", 10)
	equal(t, row.U64.V, uint64(18446744073709551615))
	equal(t, row.Huge, huge)
	equal(t, row.Price.V.String(), "1.5")
	equal(t, row.Bytes, []byte("ab"))
	equal(t, row.Bits.V, "101")
	equal(t, row.Day.V, time.Date(2026, 1, 2, 0, 0, 0, 0, time.UTC))
	equal(t, row.Span.V, duckdb.Interval{Days: 1})
	equal(t, row.UserID.V.String(), "00000000-0000-0000-0000-000000000001")
	equal(t, row.Ids[0].V.String(), "00000000-0000-0000-0000-000000000002")
	equal(t, row.Status.V, "paid")
	equal(t, row.Choice.V.Value, 2)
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
	equal(t, some, []sql.Null[string]{{V: "Ceren", Valid: true}})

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
	equal(t, text.V, "x-x")

	tick, err := queries.Backtick(ctx)
	if err != nil {
		t.Fatal(err)
	}
	equal(t, tick.V, "`")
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
		{"value missing", "name,total\nshown,3\nremoved,\n", "got NULL, column was generated as not null"},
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
				equal(t, rows, []shop.ReadEventsRow{{Name: sql.Null[string]{V: "shown", Valid: true}, Total: 3}})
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
