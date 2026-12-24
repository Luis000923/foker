<?php

namespace App\Http\Controllers;

use App\Models\Book;
use App\Models\Loan;
use Illuminate\Http\RedirectResponse;
use Illuminate\Http\Request;
use Illuminate\Http\Response;
use Illuminate\Support\Facades\DB;
use Illuminate\View\View;

class LoanController
{
    public function index(): View
    {
        return view('loans', ['loans' => Loan::with('book')->orderBy('id')->get()]);
    }

    public function store(Request $request, int $id): View|Response|RedirectResponse
    {
        $book = Book::find($id);
        if (! $book) {
            return response()->view('missing', [], 404);
        }
        $reader = trim((string) $request->input('reader', ''));
        $email = trim((string) $request->input('email', ''));
        // Same rules and messages as the original, and the same page with status 200 when something is wrong.
        $errors = array_values(array_filter([
            $reader === '' || mb_strlen($reader) > 80 ? 'Escribe tu nombre.' : null,
            filter_var($email, FILTER_VALIDATE_EMAIL) ? null : 'El correo no es válido.',
            $book->stock < 1 ? 'No quedan ejemplares.' : null,
        ]));
        if ($errors) {
            return view('book', compact('book', 'errors', 'reader', 'email'));
        }
        DB::transaction(function () use ($book, $reader, $email) {
            Loan::create(['book_id' => $book->id, 'reader' => $reader, 'email' => $email]);
            $book->decrement('stock');
        });

        return redirect("/libros/{$id}?ok=1");
    }
}
