<?php

use App\Http\Controllers\BookController;
use App\Http\Controllers\LoanController;
use App\Http\Controllers\SessionController;
use Illuminate\Support\Facades\Route;

Route::get('/', [BookController::class, 'index']);
Route::get('/libros/{id}', [BookController::class, 'show']);
Route::post('/libros/{id}', [LoanController::class, 'store']);
Route::get('/entrar', [SessionController::class, 'create']);
Route::post('/entrar', [SessionController::class, 'store']);
Route::get('/salir', [SessionController::class, 'destroy']);
Route::get('/prestamos', [LoanController::class, 'index'])->middleware('staff');

// Addresses of the original site: permanent, so links and search engines keep working.
Route::get('/libro.php', fn () => redirect('/libros/'.(int) request('id').(request()->has('ok') ? '?ok=1' : ''), 301));
Route::permanentRedirect('/login.php', '/entrar');
Route::permanentRedirect('/logout.php', '/salir');
Route::permanentRedirect('/admin.php', '/prestamos');
