<?php

namespace App\Http\Controllers;

use App\Models\Book;
use Illuminate\Http\Request;
use Illuminate\Http\Response;
use Illuminate\View\View;

class BookController
{
    public function index(Request $request): View
    {
        $q = trim((string) $request->query('q', ''));
        $books = Book::query()
            ->when($q !== '', fn ($query) => $query->whereLike('title', "%{$q}%")->orWhereLike('author', "%{$q}%"))
            ->orderBy('title')->orderBy('id')->get();

        return view('books', compact('books', 'q'));
    }

    public function show(int $id): View|Response
    {
        $book = Book::find($id);

        return $book ? view('book', ['book' => $book, 'errors' => [], 'reader' => '', 'email' => '']) : response()->view('missing', [], 404);
    }
}
